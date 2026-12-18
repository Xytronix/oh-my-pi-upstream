/**
 * Query state of the Sessions and Projects pages: page-local filters, server
 * sort and pagination. It lives in the URL hash beside the global filters, so
 * a filtered list (a project's sessions, a tool's failing sessions) is a link.
 */

import type { TimeRange, UnifiedProjectSort, UnifiedSessionSort } from "../types";
import type { RouteSelection } from "./routes";
import { formatSourceParam, type SourceSelection } from "./sources";

/** One selected host (lowercase canonical name), or `null` for every host. */
export type HostSelection = string | null;

export type SortOrder = "asc" | "desc";

/** Page-local list filters; `null` leaves a dimension unfiltered. */
export interface ListQuery {
	/** Canonical project ID, or `unknown` for sessions without a project identity. */
	project: string | null;
	agent: string | null;
	provider: string | null;
	model: string | null;
	/** Sessions that called this tool; tool counts narrow to it. */
	tool: string | null;
	/** Session title search. */
	q: string | null;
	/** Server sort key; `null` is the page default. */
	sort: string | null;
	order: SortOrder | null;
	/** 1-based page number. */
	page: number;
}

export const EMPTY_LIST_QUERY: ListQuery = Object.freeze({
	project: null,
	agent: null,
	provider: null,
	model: null,
	tool: null,
	q: null,
	sort: null,
	order: null,
	page: 1,
});

/** Filter dimensions carried in the hash, in URL order. */
const FILTER_KEYS = ["project", "agent", "provider", "model", "tool", "q"] as const;

export const SESSION_PAGE_SIZE = 50;
export const PROJECT_PAGE_SIZE = 50;

export const SESSION_SORTS: readonly UnifiedSessionSort[] = [
	"startedAt",
	"endedAt",
	"duration",
	"requests",
	"tokens",
	"cost",
	"title",
	"toolErrors",
];

export const PROJECT_SORTS: readonly UnifiedProjectSort[] = [
	"name",
	"sessions",
	"startedAt",
	"endedAt",
	"duration",
	"requests",
	"tokens",
	"cost",
	"toolErrors",
];

export const DEFAULT_SESSION_SORT: UnifiedSessionSort = "startedAt";
export const DEFAULT_PROJECT_SORT: UnifiedProjectSort = "cost";

/** Server-side limits of `/api/stats/sessions` filter values. */
const MAX_VALUE_LENGTH = 200;
const MAX_QUERY_LENGTH = 256;
const MAX_PROJECT_LENGTH = 4096;

/** A trimmed hash/filter value, or `null` when empty, oversized or containing control characters. */
export function cleanFilterValue(raw: string | null, max: number): string | null {
	const value = raw?.trim();
	if (!value || value.length > max || /[\u0000-\u001f]/u.test(value)) return null;
	return value;
}

/** Read page-local list state from hash parameters; invalid values fall back to defaults. */
export function parseListQuery(params: URLSearchParams): ListQuery {
	const pageParam = params.get("page");
	const page = pageParam !== null && /^[1-9][0-9]{0,6}$/u.test(pageParam) ? Number(pageParam) : 1;
	const order = params.get("order");
	return {
		project: cleanFilterValue(params.get("project"), MAX_PROJECT_LENGTH),
		agent: cleanFilterValue(params.get("agent"), MAX_VALUE_LENGTH),
		provider: cleanFilterValue(params.get("provider"), MAX_VALUE_LENGTH),
		model: cleanFilterValue(params.get("model"), MAX_VALUE_LENGTH),
		tool: cleanFilterValue(params.get("tool"), MAX_VALUE_LENGTH),
		q: cleanFilterValue(params.get("q"), MAX_QUERY_LENGTH),
		sort: cleanFilterValue(params.get("sort"), MAX_VALUE_LENGTH),
		order: order === "asc" || order === "desc" ? order : null,
		page,
	};
}

/** Append non-default list state to hash parameters. */
export function writeListQuery(params: URLSearchParams, query: ListQuery): void {
	for (const key of FILTER_KEYS) {
		const value = query[key];
		if (value !== null) params.set(key, value);
	}
	if (query.sort !== null) params.set("sort", query.sort);
	if (query.order !== null) params.set("order", query.order);
	if (query.page > 1) params.set("page", String(query.page));
}

/** Whether any page-local filter (not sort or page) is set. */
export function hasListFilters(query: ListQuery): boolean {
	return FILTER_KEYS.some(key => query[key] !== null);
}

/** Global filters every list request carries. */
export interface ListScope {
	range: TimeRange;
	sources: SourceSelection;
	route: RouteSelection;
	host: HostSelection;
}

/** Effective server sort for a page, ignoring keys the endpoint does not accept. */
export function effectiveSort(kind: "sessions" | "projects", query: ListQuery): { sort: string; order: SortOrder } {
	const allowed: readonly string[] = kind === "sessions" ? SESSION_SORTS : PROJECT_SORTS;
	const sort =
		query.sort !== null && allowed.includes(query.sort)
			? query.sort
			: kind === "sessions"
				? DEFAULT_SESSION_SORT
				: DEFAULT_PROJECT_SORT;
	return { sort, order: query.order ?? "desc" };
}

/**
 * Query string for `/api/stats/sessions` or `/api/stats/projects`. Title search
 * and the tool filter only narrow sessions; the projects endpoint receives the
 * same dimensions so its rollups match the session list they link to.
 */
export function listSearchParams(
	kind: "sessions" | "projects",
	scope: ListScope,
	query: ListQuery,
	pageSize: number,
): URLSearchParams {
	const params = new URLSearchParams({ range: scope.range });
	const source = formatSourceParam(scope.sources);
	if (source !== null) params.set("source", source);
	if (scope.route !== null) params.set("route", scope.route);
	if (scope.host !== null) params.set("host", scope.host);
	for (const key of FILTER_KEYS) {
		// A project page already is the project dimension.
		if (kind === "projects" && key === "project") continue;
		const value = query[key];
		if (value !== null) params.set(key, value);
	}
	const { sort, order } = effectiveSort(kind, query);
	params.set("sort", sort);
	params.set("order", order);
	params.set("limit", String(pageSize));
	params.set("offset", String((query.page - 1) * pageSize));
	return params;
}

/** Query string for one session's detail: the list scope plus independent request/gateway pages. */
export function sessionDetailSearchParams(
	scope: ListScope,
	pages: { requestPage: number; gatewayPage: number; pageSize: number },
): URLSearchParams {
	const params = new URLSearchParams({ range: scope.range });
	const source = formatSourceParam(scope.sources);
	if (source !== null) params.set("source", source);
	if (scope.route !== null) params.set("route", scope.route);
	params.set("requestLimit", String(pages.pageSize));
	params.set("requestOffset", String((pages.requestPage - 1) * pages.pageSize));
	params.set("gatewayLimit", String(pages.pageSize));
	params.set("gatewayOffset", String((pages.gatewayPage - 1) * pages.pageSize));
	return params;
}
