import { useCallback, useEffect, useState } from "react";
import { type DashboardSection, SECTIONS } from "../app/nav";
import type { TimeRange } from "../types";
import { TIME_RANGES } from "./range";
import type { RouteSelection } from "./routes";
import {
	cleanFilterValue,
	EMPTY_LIST_QUERY,
	type HostSelection,
	type ListQuery,
	parseListQuery,
	writeListQuery,
} from "./session-query";
import { formatSourceParam, parseSourceParam, type SourceSelection } from "./sources";

export interface HashRoute {
	section: DashboardSection;
	range: TimeRange;
	/** Usage sources every page is filtered to; `null` for all. */
	sources: SourceSelection;
	/** Canonical host the session and project pages are filtered to; `null` for all. */
	host: HostSelection;
	/** Gateway route every route-attributed page is filtered to; `null` for all. */
	route: RouteSelection;
	/** Deep-linked trace session file (traces only). */
	session: string | null;
	/** Page-local filters, sort and page of the Sessions and Projects lists. */
	list: ListQuery;
	/** Unified session shown in the session drawer over any page. */
	sessionId: string | null;
}

/** Sections whose page-local list state lives in the hash. */
const LIST_SECTIONS: readonly DashboardSection[] = ["sessions", "projects"];

const MAX_FILTER_LENGTH = 200;
const MAX_SESSION_ID_LENGTH = 4096;

export function parseHash(hash: string): HashRoute {
	const [pathPart, queryPart] = hash.replace(/^#\/?/, "").split("?");
	const section = (SECTIONS as readonly string[]).includes(pathPart) ? (pathPart as DashboardSection) : "overview";
	const params = new URLSearchParams(queryPart ?? "");
	const rangeParam = params.get("range");
	const range = (TIME_RANGES as readonly string[]).includes(rangeParam ?? "") ? (rangeParam as TimeRange) : "24h";
	return {
		section,
		range,
		sources: parseSourceParam(params.get("source")),
		host: cleanFilterValue(params.get("host"), MAX_FILTER_LENGTH)?.toLowerCase() ?? null,
		route: cleanFilterValue(params.get("route"), MAX_FILTER_LENGTH),
		session: params.get("s"),
		list: LIST_SECTIONS.includes(section) ? parseListQuery(params) : EMPTY_LIST_QUERY,
		sessionId: cleanFilterValue(params.get("sid"), MAX_SESSION_ID_LENGTH),
	};
}

export function buildHash({ section, range, sources, host, route, session, list, sessionId }: HashRoute): string {
	const params = new URLSearchParams({ range });
	const source = formatSourceParam(sources);
	if (source !== null) params.set("source", source);
	if (host !== null) params.set("host", host);
	if (route !== null) params.set("route", route);
	if (session) params.set("s", session);
	if (LIST_SECTIONS.includes(section)) writeListQuery(params, list);
	if (sessionId) params.set("sid", sessionId);
	// Keep source lists readable (`omp,gateway`); every other value stays percent-encoded.
	return `#/${section}?${params.toString().replace(/%2C/g, ",")}`;
}

/** Hash of another page under the current global filters, without page-specific state. */
export function sectionHash(section: DashboardSection): string {
	return buildHash({
		...parseHash(window.location.hash),
		section,
		session: null,
		list: EMPTY_LIST_QUERY,
		sessionId: null,
	});
}

/** Hash of the Sessions page under the current global filters, narrowed by `list`. */
export function sessionsHash(from: HashRoute, list: Partial<ListQuery>): string {
	return buildHash({
		...from,
		section: "sessions",
		session: null,
		sessionId: null,
		list: { ...EMPTY_LIST_QUERY, ...list },
	});
}

/**
 * Dashboard location in the URL hash (`#/models?range=7d`). Setters update
 * state synchronously and push a history entry, so the UI never waits on the
 * `hashchange` round trip.
 */
export function useHashRoute() {
	const [route, setRoute] = useState(() => parseHash(window.location.hash));

	useEffect(() => {
		const onHashChange = () => setRoute(parseHash(window.location.hash));
		window.addEventListener("hashchange", onHashChange);
		window.addEventListener("popstate", onHashChange);
		// Canonicalize a missing/partial hash without adding a history entry.
		const canonical = buildHash(parseHash(window.location.hash));
		if (window.location.hash !== canonical) history.replaceState(null, "", canonical);
		return () => {
			window.removeEventListener("hashchange", onHashChange);
			window.removeEventListener("popstate", onHashChange);
		};
	}, []);

	const navigate = useCallback((next: HashRoute) => {
		setRoute(next);
		const hash = buildHash(next);
		if (window.location.hash !== hash) history.pushState(null, "", hash);
	}, []);

	const setSection = useCallback(
		(section: DashboardSection) =>
			navigate({
				...route,
				section,
				// The deep-linked trace only applies to the traces view; list state belongs to its page.
				session: section === "traces" ? route.session : null,
				list: section === route.section ? route.list : EMPTY_LIST_QUERY,
				sessionId: null,
			}),
		[route, navigate],
	);
	// Global filters change what every page lists, so a list returns to its first page.
	const firstPage = route.list.page > 1 ? { ...route.list, page: 1 } : route.list;
	const setRange = useCallback(
		(range: TimeRange) => navigate({ ...route, range, list: firstPage }),
		[route, navigate, firstPage],
	);
	const setSources = useCallback(
		(sources: SourceSelection) => navigate({ ...route, sources, list: firstPage }),
		[route, navigate, firstPage],
	);
	const setHost = useCallback(
		(host: HostSelection) => navigate({ ...route, host, list: firstPage }),
		[route, navigate, firstPage],
	);
	const setRoute_ = useCallback(
		(next: RouteSelection) => navigate({ ...route, route: next, list: firstPage }),
		[route, navigate, firstPage],
	);
	const setSession = useCallback((session: string | null) => navigate({ ...route, session }), [route, navigate]);
	const setList = useCallback((list: ListQuery) => navigate({ ...route, list }), [route, navigate]);
	const setSessionId = useCallback((sessionId: string | null) => navigate({ ...route, sessionId }), [route, navigate]);

	return {
		...route,
		navigate,
		setSection,
		setRange,
		setSources,
		setHost,
		setRoute: setRoute_,
		setSession,
		setList,
		setSessionId,
	};
}
