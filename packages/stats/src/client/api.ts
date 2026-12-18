import type { RouteSelection } from "./data/routes";
import {
	type ListQuery,
	type ListScope,
	listSearchParams,
	PROJECT_PAGE_SIZE,
	SESSION_PAGE_SIZE,
	sessionDetailSearchParams,
} from "./data/session-query";
import { formatSourceParam, type SourceSelection } from "./data/sources";
import type {
	CostDashboardStats,
	FrustrationDashboardStats,
	FrustrationEstimate,
	FrustrationJobStatus,
	GainDashboardStats,
	GatewayStats,
	LiveStatus,
	MessageStats,
	ModelDashboardStats,
	OverviewStats,
	ProviderDashboardStats,
	ProviderWindowStats,
	RequestDetails,
	SessionSummary,
	SessionTrace,
	SourcesStats,
	SpotlightAgentScope,
	SpotlightDashboardStats,
	SpotlightSessionContext,
	TimeRange,
	ToolDashboardStats,
	UnifiedProjectsStats,
	UnifiedSessionDetail,
	UnifiedSessionsStats,
	UnpricedModelStats,
} from "./types";

const API_BASE = "/api";

/** `&source=…` for a filtered selection; nothing when every source is selected. */
function sourceQuery(sources: SourceSelection): string {
	const param = formatSourceParam(sources);
	return param === null ? "" : `&source=${param}`;
}

/** `&route=…` for one selected route; nothing when every route is selected. */
function routeQuery(route: RouteSelection): string {
	return route === null ? "" : `&route=${encodeURIComponent(route)}`;
}

export class ApiError extends Error {
	status: number;
	endpoint: string;

	constructor(status: number, endpoint: string, message: string) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.endpoint = endpoint;
	}
}

/** Prefer the server's `{ error }` body over a bare status line. */
async function readErrorMessage(res: Response, endpoint: string): Promise<string> {
	try {
		const body: unknown = await res.json();
		if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string") {
			return body.error;
		}
	} catch {
		// Non-JSON error body: fall through to the status line.
	}
	return `HTTP error ${res.status} on ${endpoint}`;
}

/**
 * Response validators keyed by the parsed body they describe. Revalidating a
 * body sends its ETag; the entry dies with the body when callers drop it.
 */
const validators = new WeakMap<object, string>();

/**
 * Fetch `endpoint` as JSON, revalidating `previous` when it came from an
 * ETag-bearing response: a 304 resolves to `previous` itself (same reference,
 * no re-parse).
 */
async function fetchJson<T>(endpoint: string, options?: RequestInit, previous?: T): Promise<T> {
	const etag = typeof previous === "object" && previous !== null ? validators.get(previous) : undefined;
	let init = options;
	if (etag) {
		const headers = new Headers(options?.headers);
		headers.set("If-None-Match", etag);
		init = { ...options, headers };
	}
	const res = await fetch(endpoint, init);
	if (res.status === 304 && etag) return previous as T;
	if (!res.ok) {
		throw new ApiError(res.status, endpoint, await readErrorMessage(res, endpoint));
	}
	const data = (await res.json()) as T;
	const nextEtag = res.headers.get("ETag");
	if (nextEtag && typeof data === "object" && data !== null) validators.set(data, nextEtag);
	return data;
}

/**
 * Spend-incurring actions carry this custom header. It forces a CORS preflight
 * the server never approves, so a cross-site page cannot trigger them.
 */
const ACTION_HEADERS = { "X-Omp-Stats-Action": "1" };

export async function getOverviewStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<OverviewStats> {
	return fetchJson<OverviewStats>(
		`${API_BASE}/stats/overview?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** Additive per-source totals plus the separate, never-added excluded gateway traffic. */
export async function getSourceStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<SourcesStats> {
	return fetchJson<SourcesStats>(
		`${API_BASE}/stats/sources?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** Unpriced requests by canonical model, provider, route, and reason; same filters as `getSourceStats`. */
export async function getUnpricedModels(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<UnpricedModelStats[]> {
	return fetchJson<UnpricedModelStats[]>(
		`${API_BASE}/stats/unpriced-models?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** Non-additive gateway transport view; `sources` filters by the linked or promoted message's source. */
export async function getGatewayStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<GatewayStats> {
	return fetchJson<GatewayStats>(
		`${API_BASE}/stats/gateway?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** `route` narrows every aggregate to one gateway route; `null` spans all routes. */
export async function getModelDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<ModelDashboardStats> {
	return fetchJson<ModelDashboardStats>(
		`${API_BASE}/stats/model-dashboard?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

export async function getCostDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<CostDashboardStats> {
	return fetchJson<CostDashboardStats>(
		`${API_BASE}/stats/costs?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** Newest requests, server-scoped to `route` when one is selected; `null` spans all routes. */
export async function getRecentRequests(
	limit: number,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<MessageStats[]> {
	return fetchJson<MessageStats[]>(
		`${API_BASE}/stats/recent?limit=${limit}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

export async function getRecentErrors(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	limit = 50,
	signal?: AbortSignal,
): Promise<MessageStats[]> {
	return fetchJson<MessageStats[]>(
		`${API_BASE}/stats/errors?range=${encodeURIComponent(range)}&limit=${limit}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

export async function getRequestDetails(id: number, signal?: AbortSignal): Promise<RequestDetails> {
	return fetchJson<RequestDetails>(`${API_BASE}/request/${id}`, { signal });
}

/** Whether the page may close the dashboard (`omp stats` shown in place of a Tern block). */
export async function getClosable(signal?: AbortSignal): Promise<boolean> {
	const { closable } = await fetchJson<{ closable: boolean }>(`${API_BASE}/close`, { signal });
	return closable;
}

/** Close the dashboard: its host takes the page away and stops serving it. */
export async function closeDashboard(): Promise<void> {
	const endpoint = `${API_BASE}/close`;
	const res = await fetch(endpoint, { method: "POST", headers: ACTION_HEADERS });
	if (!res.ok) throw new ApiError(res.status, endpoint, await readErrorMessage(res, endpoint));
}

/** Ask the server to start a background sync; progress arrives on the `/api/events` stream. */
export async function requestSync(): Promise<LiveStatus> {
	return fetchJson<LiveStatus>(`${API_BASE}/sync`, { method: "POST" });
}

export async function getFrustrationDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	signal?: AbortSignal,
): Promise<FrustrationDashboardStats> {
	return fetchJson<FrustrationDashboardStats>(
		`${API_BASE}/stats/frustration?range=${encodeURIComponent(range)}${sourceQuery(sources)}`,
		{ signal },
	);
}

/** Pre-run cost quote for judging every unjudged message in `range`. */
export async function getFrustrationEstimate(range: TimeRange, signal?: AbortSignal): Promise<FrustrationEstimate> {
	return fetchJson<FrustrationEstimate>(`${API_BASE}/frustration/estimate?range=${encodeURIComponent(range)}`, {
		signal,
	});
}

/** Start the judge run over the unjudged messages in `range`. Spends money. */
export async function startFrustrationRun(range: TimeRange): Promise<FrustrationJobStatus> {
	return fetchJson<FrustrationJobStatus>(`${API_BASE}/frustration/judge?range=${encodeURIComponent(range)}`, {
		method: "POST",
		headers: ACTION_HEADERS,
	});
}

export async function cancelFrustrationRun(): Promise<FrustrationJobStatus> {
	return fetchJson<FrustrationJobStatus>(`${API_BASE}/frustration/cancel`, {
		method: "POST",
		headers: ACTION_HEADERS,
	});
}

export async function getGainDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	project?: string | null,
	signal?: AbortSignal,
): Promise<GainDashboardStats> {
	const params = new URLSearchParams({ range });
	if (project) params.set("project", project);
	return fetchJson<GainDashboardStats>(`${API_BASE}/stats/gain?${params}${sourceQuery(sources)}`, { signal });
}

export async function getSpotlightDashboardStats(
	range: TimeRange = "24h",
	agent: SpotlightAgentScope = "all",
	signal?: AbortSignal,
): Promise<SpotlightDashboardStats> {
	return fetchJson<SpotlightDashboardStats>(
		`${API_BASE}/stats/spotlight?range=${encodeURIComponent(range)}&agent=${encodeURIComponent(agent)}`,
		{ signal },
	);
}

/** One experiment session's context per request, with and without shaping. */
export async function getSpotlightSessionContext(file: string, signal?: AbortSignal): Promise<SpotlightSessionContext> {
	return fetchJson<SpotlightSessionContext>(`${API_BASE}/stats/spotlight/session?file=${encodeURIComponent(file)}`, {
		signal,
	});
}

export async function getToolDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<ToolDashboardStats> {
	return fetchJson<ToolDashboardStats>(
		`${API_BASE}/stats/tools?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

export async function getProviderDashboardStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	signal?: AbortSignal,
): Promise<ProviderDashboardStats> {
	return fetchJson<ProviderDashboardStats>(
		`${API_BASE}/stats/providers?range=${encodeURIComponent(range)}${sourceQuery(sources)}${routeQuery(route)}`,
		{ signal },
	);
}

/** Subscription-window insights (all providers) plus utilization series for `provider` only. */
export async function getProviderWindowStats(
	range: TimeRange,
	sources: SourceSelection,
	route: RouteSelection,
	provider: string | null,
	signal?: AbortSignal,
): Promise<ProviderWindowStats> {
	const params = new URLSearchParams({ range });
	if (provider !== null) params.set("provider", provider);
	return fetchJson<ProviderWindowStats>(
		`${API_BASE}/stats/provider-windows?${params}${sourceQuery(sources)}${routeQuery(route)}`,
		{
			signal,
		},
	);
}

export async function getSessions(
	limit: number,
	sources: SourceSelection,
	route: RouteSelection,
	q?: string,
	signal?: AbortSignal,
): Promise<SessionSummary[]> {
	const params = new URLSearchParams({ limit: String(limit) });
	if (q) params.set("q", q);
	return fetchJson<SessionSummary[]>(`${API_BASE}/sessions?${params}${sourceQuery(sources)}${routeQuery(route)}`, {
		signal,
	});
}

/**
 * Pass the last trace for `file` as `previous` to revalidate it: an unchanged
 * trace resolves to that same object without downloading or parsing the body.
 */
export async function getSessionTrace(
	file: string,
	signal?: AbortSignal,
	previous?: SessionTrace,
): Promise<SessionTrace> {
	// `no-store`: validation is ours (above); the browser cache would only keep a second multi-MB copy.
	return fetchJson<SessionTrace>(
		`${API_BASE}/session/trace?file=${encodeURIComponent(file)}`,
		{ signal, cache: "no-store" },
		previous,
	);
}

/** Fetch one full journal entry for the span drawer. Entries are opaque JSON. */
export async function getSessionEntryDetail(
	file: string,
	id: string,
	signal?: AbortSignal,
): Promise<{ entry: unknown }> {
	return fetchJson<{ entry: unknown }>(
		`${API_BASE}/session/entry?file=${encodeURIComponent(file)}&id=${encodeURIComponent(id)}`,
		{ signal },
	);
}

/** One page of unified sessions across hosts and sources, sorted and filtered on the server. */
export async function getUnifiedSessions(
	scope: ListScope,
	query: ListQuery,
	signal?: AbortSignal,
): Promise<UnifiedSessionsStats> {
	const params = listSearchParams("sessions", scope, query, SESSION_PAGE_SIZE);
	return fetchJson<UnifiedSessionsStats>(`${API_BASE}/stats/sessions?${params}`, { signal });
}

/** One page of canonical project rollups; `query` narrows the sessions they sum. */
export async function getUnifiedProjects(
	scope: ListScope,
	query: ListQuery,
	signal?: AbortSignal,
	pageSize = PROJECT_PAGE_SIZE,
): Promise<UnifiedProjectsStats> {
	const params = listSearchParams("projects", scope, query, pageSize);
	return fetchJson<UnifiedProjectsStats>(`${API_BASE}/stats/projects?${params}`, { signal });
}

/** One session with its subagent tree, tool summary and independently paginated requests and gateway rows. */
export async function getUnifiedSessionDetail(
	id: string,
	scope: ListScope,
	pages: { requestPage: number; gatewayPage: number; pageSize: number },
	signal?: AbortSignal,
): Promise<UnifiedSessionDetail> {
	const params = sessionDetailSearchParams(scope, pages);
	return fetchJson<UnifiedSessionDetail>(`${API_BASE}/stats/sessions/${encodeURIComponent(id)}?${params}`, {
		signal,
	});
}
