import type { Database } from "bun:sqlite";
import { initDb, unpricedRequestSql } from "../db";
import type {
	FrustrationDashboardStats,
	GainDashboardStats,
	GatewayClientStats,
	GatewayLatency,
	GatewayModelStats,
	GatewayOutcomeStats,
	GatewayProviderStats,
	GatewayRequestClassStats,
	GatewayStats,
	GatewayStatusStats,
	GatewayTotals,
	GatewayVirtualKeyStats,
	ProviderWindowStats,
	SourcesStats,
	StatsSource,
	StatsSourceTotals,
	UnjournaledGatewayTotals,
	UnpricedModelStats,
} from "../shared-types";
import { currentRouteFilter, currentSourceFilter, includesSource, sourcePredicate, STATS_SOURCES } from "./filter";

function cutoffClause(column: string, cutoff: number | null): { sql: string; params: number[] } {
	return cutoff === null ? { sql: "", params: [] } : { sql: ` AND ${column} >= ?`, params: [cutoff] };
}

/** Additive totals come only from canonical messages, never directly from gateway facts. */
export async function getSourceStats(cutoff: number | null = null): Promise<SourcesStats> {
	const database = await initDb();
	const predicate = sourcePredicate();
	const range = cutoffClause("timestamp", cutoff);
	const rows = database
		.query(`SELECT source, COUNT(*) AS totalRequests,
			COALESCE(SUM(input_tokens), 0) AS totalInputTokens,
			COALESCE(SUM(output_tokens), 0) AS totalOutputTokens,
			COALESCE(SUM(cache_read_tokens), 0) AS totalCacheReadTokens,
			COALESCE(SUM(cache_write_tokens), 0) AS totalCacheWriteTokens,
			COALESCE(SUM(total_tokens), 0) AS totalTokens,
			TOTAL(cost_total) AS totalCost,
			SUM(CASE WHEN estimated = 1 THEN 1 ELSE 0 END) AS estimatedRequests,
			SUM(${unpricedRequestSql("")}) AS unpricedRequests,
			SUM(CASE WHEN cost_provenance = 'catalog-free' THEN 1 ELSE 0 END) AS freeRequests,
			SUM(CASE WHEN tokens_known = 0 THEN 1 ELSE 0 END) AS unknownTokenRequests
			FROM messages WHERE ${predicate.sql}${range.sql}
			GROUP BY source`)
		.all(...predicate.params, ...range.params) as Omit<StatsSourceTotals, "pricedRequests" | "lastIngestedAt">[];
	const bySource = new Map(
		rows.map(row => [row.source, { ...row, pricedRequests: row.totalRequests - row.unpricedRequests }]),
	);
	const ingests = database.query("SELECT source, ingested_at FROM source_ingests").all() as {
		source: StatsSource;
		ingested_at: number;
	}[];
	const lastIngest = new Map(ingests.map(row => [row.source, row.ingested_at]));
	return {
		sources: (currentSourceFilter() ?? STATS_SOURCES).map(source => ({
			source,
			totalRequests: 0,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalCacheReadTokens: 0,
			totalCacheWriteTokens: 0,
			totalTokens: 0,
			totalCost: 0,
			estimatedRequests: 0,
			pricedRequests: 0,
			unpricedRequests: 0,
			freeRequests: 0,
			unknownTokenRequests: 0,
			...bySource.get(source),
			lastIngestedAt: lastIngest.get(source) ?? null,
		})),
		unjournaledGateway: getUnjournaledGatewayTotals(database, cutoff),
	};
}

/**
 * Unpriced requests grouped by canonical model, provider, route, and the
 * reason pricing refused them, under the same source/route filter and request
 * time range as {@link getSourceStats}, so the rows sum to its unpriced counts.
 */
export async function getUnpricedModelStats(cutoff: number | null = null): Promise<UnpricedModelStats[]> {
	const database = await initDb();
	const predicate = sourcePredicate();
	const range = cutoffClause("timestamp", cutoff);
	return database
		.query(`SELECT model, provider, route, pricing_reason AS reason, COUNT(*) AS requests,
			COALESCE(SUM(total_tokens), 0) AS totalTokens, MAX(timestamp) AS lastTimestamp
			FROM messages
			WHERE (${unpricedRequestSql("")}) = 1 AND ${predicate.sql}${range.sql}
			GROUP BY model, provider, route, pricing_reason
			ORDER BY requests DESC, totalTokens DESC, model, provider, route`)
		.all(...predicate.params, ...range.params) as UnpricedModelStats[];
}

const GATEWAY_JOIN = `LEFT JOIN messages linked ON linked.id = g.linked_message_id
	LEFT JOIN messages retry ON retry.id = g.retry_message_id
	LEFT JOIN messages promoted ON promoted.id = g.promoted_message_id`;
const GATEWAY_TOTALS = `COUNT(*) AS totalRequests,
	SUM(g.prompt_tokens) AS totalInputTokens,
	SUM(g.completion_tokens) AS totalOutputTokens,
	SUM(g.cache_read_tokens) AS totalCacheReadTokens,
	SUM(g.cache_write_tokens) AS totalCacheWriteTokens,
	SUM(g.total_tokens) AS totalTokens,
	SUM(g.cost) AS totalCost,
	COALESCE(SUM(CASE WHEN g.prompt_tokens IS NULL OR g.completion_tokens IS NULL THEN 1 ELSE 0 END), 0) AS unknownTokenRequests,
	COALESCE(SUM(CASE WHEN g.linked_message_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS linkedRequests,
	COALESCE(SUM(CASE WHEN g.retry_message_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS retryRequests,
	COALESCE(SUM(CASE WHEN g.linked_message_id IS NULL AND g.retry_message_id IS NULL AND g.promoted_message_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS gatewayOnlyRequests,
	COALESCE(SUM(CASE WHEN g.linked_message_id IS NULL AND g.retry_message_id IS NULL AND g.promoted_message_id IS NULL
		AND g.accounting_status != 'unjournaled' THEN 1 ELSE 0 END), 0) AS pendingRequests,
	SUM(CASE WHEN g.linked_message_id IS NOT NULL THEN g.cost END) AS linkedCost,
	SUM(CASE WHEN g.retry_message_id IS NOT NULL THEN g.cost END) AS retryCost,
	SUM(CASE WHEN g.linked_message_id IS NULL AND g.retry_message_id IS NULL AND g.promoted_message_id IS NOT NULL THEN g.cost END) AS gatewayOnlyCost,
	SUM(CASE WHEN g.linked_message_id IS NULL AND g.retry_message_id IS NULL AND g.promoted_message_id IS NULL
		AND g.accounting_status != 'unjournaled' THEN g.cost END) AS pendingCost,
	AVG(g.latency) AS avgLatency,
	AVG(g.upstream_latency) AS avgUpstreamLatency,
	COALESCE(SUM(CASE WHEN LOWER(TRIM(g.status)) = 'success'
		AND linked.stop_reason IN ('error', 'aborted') THEN 1 ELSE 0 END), 0) AS clientSideFailureAfterGatewaySuccessRequests,
	COALESCE(SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN 1 ELSE 0 END), 0) AS unjournaledRequests,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.prompt_tokens END) AS unjournaledInputTokens,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.completion_tokens END) AS unjournaledOutputTokens,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.cache_read_tokens END) AS unjournaledCacheReadTokens,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.cache_write_tokens END) AS unjournaledCacheWriteTokens,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.total_tokens END) AS unjournaledTokens,
	SUM(CASE WHEN g.accounting_status = 'unjournaled' THEN g.cost END) AS unjournaledCost,
	COALESCE(SUM(CASE WHEN g.accounting_status = 'unjournaled'
		AND (g.prompt_tokens IS NULL OR g.completion_tokens IS NULL) THEN 1 ELSE 0 END), 0) AS unjournaledUnknownTokenRequests,
	COALESCE(SUM(CASE WHEN g.accounting_status = 'unjournaled'
		AND g.cost IS NULL THEN 1 ELSE 0 END), 0) AS unjournaledUnpricedRequests`;

type GatewayTotalsRow<T extends GatewayTotals> = Omit<T, "unjournaledGateway"> & {
	unjournaledInputTokens: number | null;
	unjournaledOutputTokens: number | null;
	unjournaledCacheReadTokens: number | null;
	unjournaledCacheWriteTokens: number | null;
	unjournaledTokens: number | null;
	unjournaledCost: number | null;
	unjournaledUnknownTokenRequests: number;
	unjournaledUnpricedRequests: number;
};

function withUnjournaledGateway<T extends GatewayTotals>(row: GatewayTotalsRow<T>): T {
	const {
		unjournaledInputTokens,
		unjournaledOutputTokens,
		unjournaledCacheReadTokens,
		unjournaledCacheWriteTokens,
		unjournaledTokens,
		unjournaledCost,
		unjournaledUnknownTokenRequests,
		unjournaledUnpricedRequests,
		...totals
	} = row;
	return {
		...totals,
		unjournaledGateway: {
			additive: false,
			totalRequests: row.unjournaledRequests,
			totalInputTokens: unjournaledInputTokens,
			totalOutputTokens: unjournaledOutputTokens,
			totalCacheReadTokens: unjournaledCacheReadTokens,
			totalCacheWriteTokens: unjournaledCacheWriteTokens,
			totalTokens: unjournaledTokens,
			totalCost: unjournaledCost,
			unknownTokenRequests: unjournaledUnknownTokenRequests,
			unpricedRequests: unjournaledUnpricedRequests,
		},
	} as unknown as T;
}

/** Keep excluded observations on the same source and request-time scope as the gateway view. */
function gatewayScope(cutoff: number | null): { where: string; params: (string | number)[] } {
	// Route follows the same attribution as source: the linked or promoted canonical
	// message's route, else the observation's own canonical route (pending/unjournaled).
	const predicate = sourcePredicate(
		"COALESCE(linked.source, retry.source, promoted.source, 'gateway')",
		"COALESCE(linked.route, retry.route, promoted.route, g.route)",
	);
	return {
		where: `${predicate.sql}${cutoff === null ? "" : " AND g.timestamp >= ?"}`,
		params: [...predicate.params, ...(cutoff === null ? [] : [cutoff])],
	};
}

function getUnjournaledGatewayTotals(database: Database, cutoff: number | null): UnjournaledGatewayTotals {
	const { where, params } = gatewayScope(cutoff);
	const totals = database
		.query(`SELECT COUNT(*) AS totalRequests,
			SUM(g.prompt_tokens) AS totalInputTokens,
			SUM(g.completion_tokens) AS totalOutputTokens,
			SUM(g.cache_read_tokens) AS totalCacheReadTokens,
			SUM(g.cache_write_tokens) AS totalCacheWriteTokens,
			SUM(g.total_tokens) AS totalTokens,
			SUM(g.cost) AS totalCost,
			COALESCE(SUM(CASE WHEN g.prompt_tokens IS NULL OR g.completion_tokens IS NULL THEN 1 ELSE 0 END), 0) AS unknownTokenRequests,
			COALESCE(SUM(CASE WHEN g.cost IS NULL THEN 1 ELSE 0 END), 0) AS unpricedRequests
			FROM gateway_requests g ${GATEWAY_JOIN}
			WHERE ${where} AND g.accounting_status = 'unjournaled'`)
		.get(...params) as Omit<UnjournaledGatewayTotals, "additive">;
	return { additive: false, ...totals };
}

/** Compute exact nearest-rank percentiles in SQLite, without materializing gateway history in JS. */
function gatewayLatency(
	database: Database,
	where: string,
	params: (string | number)[],
	column: "latency" | "upstream_latency",
): GatewayLatency {
	return database
		.query(`WITH ranked AS (
			SELECT g.${column} AS value, ROW_NUMBER() OVER (ORDER BY g.${column}) AS position,
				COUNT(*) OVER () AS n
			FROM gateway_requests g ${GATEWAY_JOIN}
			WHERE ${where} AND g.${column} IS NOT NULL
		)
		SELECT COUNT(*) AS samples,
			MAX(CASE WHEN position = (n + 1) / 2 THEN value END) AS p50,
			MAX(CASE WHEN position = (n * 95 + 99) / 100 THEN value END) AS p95
		FROM ranked`)
		.get(...params) as GatewayLatency;
}

/**
 * Non-additive transport view. Attribute correlated traffic to the linked or
 * promoted message source; an unmatched request belongs to gateway until linked.
 */
export async function getGatewayStats(cutoff: number | null = null): Promise<GatewayStats> {
	const database = await initDb();
	const { where, params } = gatewayScope(cutoff);
	const from = `FROM gateway_requests g ${GATEWAY_JOIN} WHERE ${where}`;
	const grouped = <T extends GatewayTotals>(dimensions: string, groupBy: string): T[] => {
		const rows = database
			.query(`SELECT ${dimensions}, ${GATEWAY_TOTALS} ${from}
				GROUP BY ${groupBy} ORDER BY totalRequests DESC, ${groupBy}`)
			.all(...params) as GatewayTotalsRow<T>[];
		return rows.map(row => withUnjournaledGateway<T>(row));
	};
	return {
		view: "gateway",
		additive: false,
		sourceAttribution: "linked-message-or-retry-message-or-promoted-message-otherwise-gateway",
		totals: withUnjournaledGateway(
			database.query(`SELECT ${GATEWAY_TOTALS} ${from}`).get(...params) as GatewayTotalsRow<GatewayTotals>,
		),
		latency: gatewayLatency(database, where, params, "latency"),
		upstreamLatency: gatewayLatency(database, where, params, "upstream_latency"),
		byClient: grouped<GatewayClientStats>(
			"g.app AS app, g.user_agent AS userAgent, g.virtual_key_name AS virtualKeyName",
			"g.app, g.user_agent, g.virtual_key_name",
		),
		byVirtualKey: grouped<GatewayVirtualKeyStats>("g.virtual_key_name AS virtualKeyName", "g.virtual_key_name"),
		byProvider: grouped<GatewayProviderStats>("g.provider AS provider", "g.provider"),
		byModel: grouped<GatewayModelStats>("g.model AS model, g.provider AS provider", "g.model, g.provider"),
		byStatus: grouped<GatewayStatusStats>(
			"g.status AS status, g.stop_reason AS stopReason",
			"g.status, g.stop_reason",
		),
		byRequestClass: grouped<GatewayRequestClassStats>("g.request_class AS requestClass", "g.request_class"),
		byOutcome: grouped<GatewayOutcomeStats>(
			"g.status AS gatewayStatus, COALESCE(linked.stop_reason, retry.stop_reason) AS localStopReason",
			"g.status, COALESCE(linked.stop_reason, retry.stop_reason)",
		),
	};
}

/** Whether the session tree rooted at `file` journaled any request inside the active source/route filter. */
async function sessionHasFilteredRequest(file: string): Promise<boolean> {
	const database = await initDb();
	const predicate = sourcePredicate();
	// Subagent transcripts live under `<root without .jsonl>/`.
	const tree = `${file.endsWith(".jsonl") ? file.slice(0, -".jsonl".length) : file}/`;
	return (
		database
			.query(`SELECT 1 FROM messages
				WHERE (session_file = ? OR substr(session_file, 1, length(?)) = ?) AND ${predicate.sql} LIMIT 1`)
			.get(file, tree, tree, ...predicate.params) !== null
	);
}

/**
 * Local-only dashboards have no imported counterpart, and frustration, gain,
 * and subscription windows are not attributed to gateway routes. When OMP is
 * excluded, or a route filter is active for such data, answer as not
 * applicable rather than with unfiltered totals. Route-attributed local reads
 * stay scoped through stored message routes: the session list via session
 * rollups, a single trace only when its tree journaled a matching request.
 */
export async function sourceExcludedResponse(path: string, params: URLSearchParams): Promise<Response | null> {
	const ompExcluded = !includesSource("omp");
	if (!ompExcluded && currentRouteFilter() === null) return null;
	const reason = ompExcluded
		? "This endpoint contains only OMP data; include omp in the source filter."
		: "This endpoint's data is not attributed to gateway routes; clear the route filter.";
	if (path === "/api/stats/frustration") {
		const stats: FrustrationDashboardStats = {
			overall: { messages: 0, judged: 0, annoyed: 0, atAssistant: 0, angry: 0 },
			byModel: [],
			judgeAvailable: false,
			job: {
				state: "idle",
				total: 0,
				done: 0,
				failed: 0,
				cost: 0,
				judge: null,
				error: null,
				startedAt: null,
				finishedAt: null,
				concurrency: 0,
			},
		};
		return Response.json(stats);
	}
	if (path === "/api/frustration/estimate") return Response.json({ available: false, reason });
	if (path === "/api/frustration/judge" || path === "/api/frustration/cancel") {
		return Response.json({ error: reason }, { status: 400 });
	}
	if (path === "/api/stats/gain") {
		const totals = {
			savedTokens: 0,
			savedBytes: 0,
			hits: 0,
			outputBytes: 0,
			originalBytes: 0,
			reductionPercent: null,
		};
		const stats: GainDashboardStats = {
			overall: totals,
			bySource: { snapcompact: totals, compaction: totals },
			timeSeries: [],
			project: params.get("project")?.trim() || null,
			projects: [],
		};
		return Response.json(stats);
	}
	if (path === "/api/stats/provider-windows") {
		const stats: ProviderWindowStats = { windowInsights: [], usageSeries: [] };
		return Response.json(stats);
	}
	if (path === "/api/sessions") return ompExcluded ? Response.json([]) : null;
	if (path === "/api/session/trace" || path === "/api/session/entry") {
		const file = params.get("file");
		// A missing file is the endpoint's own 400; otherwise the tree must hold a request in scope.
		if (ompExcluded || (file !== null && !(await sessionHasFilteredRequest(file)))) {
			return Response.json({ error: "session not found" }, { status: 404 });
		}
	}
	return null;
}
