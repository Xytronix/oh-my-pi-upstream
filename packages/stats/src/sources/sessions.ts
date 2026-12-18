import type { Database } from "bun:sqlite";
import { getDataVersion, initDb } from "../db";
import type {
	AgentsViewSessionMetadata,
	CostProvenance,
	SessionMetadataValue,
	SessionOrigin,
	StatsPage,
	StatsSource,
	UnifiedProjectSort,
	UnifiedProjectSummary,
	UnifiedProjectsStats,
	UnifiedSessionDetail,
	UnifiedSessionGatewayObservation,
	UnifiedSessionRequest,
	UnifiedSessionSort,
	UnifiedSessionSummary,
	UnifiedSessionToolSummary,
	UnifiedSessionTreeNode,
	UnifiedSessionUsage,
	UnifiedSessionsStats,
} from "../shared-types";
import { currentRouteFilter, currentSourceFilter, sourcePredicate } from "./filter";
import { canonicalProject, inferenceProjectIdForRemote } from "./projects";
import { deriveSessionTitle, subagentTaskName } from "./titles";

const PAGE_MAX = 200;
/** Range starts snap down to this step, so requests inside one step share a snapshot. */
const CUTOFF_STEP_MS = 60_000;
const SESSION_SORTS: readonly string[] = [
	"startedAt",
	"endedAt",
	"duration",
	"requests",
	"tokens",
	"cost",
	"title",
	"toolErrors",
];
const PROJECT_SORTS: readonly string[] = [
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
const PRECEDENCE: Record<SessionOrigin, number> = {
	transcript: 0,
	ledger: 1,
	agentsview: 2,
	supervisor: 3,
	gateway: 4,
};
const PROVENANCES: readonly CostProvenance[] = [
	"source",
	"catalog-public",
	"catalog-gateway",
	"catalog-free",
	"no-usage",
	"non-billable",
	"unpriced",
];
const USAGE_TOTALS = [
	"requests",
	"successfulRequests",
	"failedRequests",
	"abortedRequests",
	"totalInputTokens",
	"totalOutputTokens",
	"totalCacheReadTokens",
	"totalCacheWriteTokens",
	"totalTokens",
	"totalCost",
	"pricedRequests",
	"unpricedRequests",
	"freeRequests",
	"noUsageRequests",
	"estimatedRequests",
	"unknownTokenRequests",
] as const satisfies readonly (keyof Omit<UnifiedSessionUsage, "costProvenance">)[];
const AV_FIELDS = [
	"project",
	"machine",
	"agent",
	"cwd",
	"started_at",
	"ended_at",
	"parent_session_id",
	"git_root",
	"git_remote",
	"agent_label",
	"labels",
	"entrypoint",
	"display_name",
	"session_name",
	"message_count",
	"user_message_count",
	"file_path",
	"file_size",
	"file_mtime",
	"relationship_type",
	"total_output_tokens",
	"peak_context_tokens",
	"has_total_output_tokens",
	"has_peak_context_tokens",
	"is_automated",
	"tool_failure_signal_count",
	"tool_retry_count",
	"edit_churn_count",
	"consecutive_failure_max",
	"outcome",
	"outcome_confidence",
	"ended_with_role",
	"final_failure_streak",
	"compaction_count",
	"mid_task_compaction_count",
	"context_pressure_max",
	"health_score",
	"health_grade",
	"has_tool_calls",
	"has_context_data",
	"quality_signal_version",
	"short_prompt_count",
	"unstructured_start",
	"missing_success_criteria_count",
	"missing_verification_count",
	"duplicate_prompt_count",
	"no_code_context_count",
	"runaway_tool_loop_count",
	"git_branch",
	"source_session_id",
	"source_version",
	"transcript_fidelity",
	"parser_malformed_lines",
	"is_truncated",
	"termination_status",
	"source_url",
	"repository_path",
	"worktree_name",
	"worktree_root_path",
	"worktree_relationship",
	"checkout_state",
	"remote_resolution",
] as const satisfies readonly (keyof AgentsViewSessionMetadata)[];
const SUPERVISOR_FIELDS: readonly string[] = [
	"supervisor_only",
	"supervisor_job_id",
	"supervisor_job_ids",
	"supervisor_machine",
	"supervisor_status",
	"root_session_id",
	"transcript_fidelity",
	"model_selector",
	"initial_model_selector",
	"model_selectors",
];
const CORRELATION_FIELDS = [
	"parent-session",
	"project",
	"host",
	"purpose",
	"agent",
	"omp-version",
	"raw_host",
	"git_branch",
	"role",
	"file_path",
	"inference_parent_id",
	"inference_project",
	"model_selector",
	"initial_model_selector",
	"model_selectors",
	"producer_hostname",
	"supervisor_only",
	"supervisor_job_id",
	"supervisor_job_ids",
	"supervisor_machine",
	"root_session_id",
	"supervisor_status",
	"transcript_fidelity",
];
const CONTENT_KEYS: Record<string, true> = {
	content: true,
	messages: true,
	message: true,
	first_message: true,
	prompt: true,
	completion: true,
	transcript: true,
	arguments: true,
	args: true,
	result: true,
	output: true,
	text: true,
};

export interface SessionQueryOptions {
	cutoff?: number | null;
	hosts?: readonly string[];
	project?: string | null;
	agents?: readonly string[];
	models?: readonly string[];
	providers?: readonly string[];
	/** Keep sessions that called one of these tools; their tool counts cover only those tools. */
	tools?: readonly string[];
	q?: string;
	limit?: number;
	offset?: number;
	sort?: UnifiedSessionSort | UnifiedProjectSort;
	order?: "asc" | "desc";
	requestLimit?: number;
	requestOffset?: number;
	gatewayLimit?: number;
	gatewayOffset?: number;
}

export class SessionQueryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SessionQueryError";
	}
}

function integerParam(params: URLSearchParams, name: string, fallback: number, max: number): number {
	const raw = params.get(name);
	if (raw === null) return fallback;
	if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) throw new SessionQueryError(`Invalid ${name}: expected an integer.`);
	const value = Number(raw);
	if (!Number.isSafeInteger(value) || value > max || ((name.endsWith("Limit") || name === "limit") && value < 1)) {
		throw new SessionQueryError(
			`Invalid ${name}: expected ${name.endsWith("Limit") || name === "limit" ? "1" : "0"}..${max}.`,
		);
	}
	return value;
}

function listParam(params: URLSearchParams, name: string): string[] | undefined {
	const raw = params.get(name);
	if (raw === null) return undefined;
	const values = raw.split(",").map(value => value.trim());
	if (values.length > 32 || values.some(value => !value || value.length > 200 || /[\u0000-\u001f]/u.test(value))) {
		throw new SessionQueryError(
			`Invalid ${name} filter: expected up to 32 nonempty values of at most 200 characters.`,
		);
	}
	return [...new Set(values)];
}

/** Source/route parsing remains in the server's existing async-local filter scope. */
export function parseSessionQuery(
	params: URLSearchParams,
	cutoff: number | null,
	projects = false,
): SessionQueryOptions {
	const sort = params.get("sort") ?? (projects ? "cost" : "startedAt");
	if (!(projects ? PROJECT_SORTS : SESSION_SORTS).includes(sort))
		throw new SessionQueryError(`Invalid sort: ${sort.slice(0, 200)}.`);
	const order = params.get("order") ?? "desc";
	if (order !== "asc" && order !== "desc") throw new SessionQueryError("Invalid order: expected asc or desc.");
	const rawQuery = params.get("q");
	if (rawQuery && (rawQuery.length > 256 || /[\u0000-\u001f]/u.test(rawQuery)))
		throw new SessionQueryError("Invalid q: title search is limited to 256 characters.");
	const q = rawQuery?.trim();
	const project = params.get("project");
	if (project !== null && (!project.trim() || project.length > 4096 || /[\u0000-\u001f]/u.test(project)))
		throw new SessionQueryError("Invalid project filter.");
	const limit = integerParam(params, "limit", 50, PAGE_MAX);
	const offset = integerParam(params, "offset", 0, Number.MAX_SAFE_INTEGER);
	return {
		cutoff: cutoff === null ? null : Math.floor(cutoff / CUTOFF_STEP_MS) * CUTOFF_STEP_MS,
		hosts: listParam(params, "host")?.map(host => host.toLowerCase()),
		project: project?.trim(),
		agents: listParam(params, "agent"),
		models: listParam(params, "model"),
		providers: listParam(params, "provider"),
		tools: listParam(params, "tool"),
		q,
		limit,
		offset,
		sort: sort as SessionQueryOptions["sort"],
		order,
		requestLimit: integerParam(params, "requestLimit", limit, PAGE_MAX),
		requestOffset: integerParam(params, "requestOffset", offset, Number.MAX_SAFE_INTEGER),
		gatewayLimit: integerParam(params, "gatewayLimit", 50, PAGE_MAX),
		gatewayOffset: integerParam(params, "gatewayOffset", 0, Number.MAX_SAFE_INTEGER),
	};
}

type SessionRow = {
	session_file: string;
	session_id: string;
	source: StatsSource;
	origin: SessionOrigin;
	host: string;
	machine: string | null;
	agent: string;
	agent_name: string | null;
	parent_session_id: string | null;
	title: string | null;
	cwd: string | null;
	git_root: string | null;
	git_remote: string | null;
	project_id: string | null;
	project_name: string | null;
	started_at: number | null;
	ended_at: number | null;
	metadata_json: string | null;
};
type UsageRow = UnifiedSessionUsage & {
	sessionId: string;
	firstTimestamp: number | null;
	lastTimestamp: number | null;
	models: string;
	providers: string;
	routes: string;
	sources: string;
};
type ToolRow = UnifiedSessionToolSummary & { sessionId: string };

/** Sort keys and filter results for one session; its summary is built only if the page returns it. */
type SortableSession = Pick<
	UnifiedSessionSummary,
	| "id"
	| "host"
	| "title"
	| "startedAt"
	| "endedAt"
	| "duration"
	| "totalTokens"
	| "totalCost"
	| "requests"
	| "toolErrors"
> & { project: UnifiedSessionSummary["project"] };
type SessionCandidate = SortableSession & {
	usage: UnifiedSessionUsage;
	toolCalls: number;
	winner: SessionRow;
	aliases: SessionRow[];
	counts: (UsageRow & Record<string, number>) | undefined;
	agentName: string | null;
	sessionTools: UnifiedSessionToolSummary[];
};

type SessionSnapshot = {
	database: Database;
	candidates: SessionCandidate[];
	tools: Map<string, UnifiedSessionToolSummary[]>;
	projects: Map<string, UnifiedSessionSummary["project"]>;
};

function compare(a: string | number, b: string | number): number {
	return a < b ? -1 : a > b ? 1 : 0;
}
function strings(value: string | null | undefined): string[] {
	if (!value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((item): item is string => typeof item === "string").sort(compare)
			: [];
	} catch {
		return [];
	}
}
function object(value: string | null): Record<string, unknown> {
	if (!value) return {};
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function metadataValue(value: unknown, depth = 0): SessionMetadataValue | undefined {
	if (depth > 8) return undefined;
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value))
		return value
			.map(item => metadataValue(item, depth + 1))
			.filter((item): item is SessionMetadataValue => item !== undefined);
	if (typeof value !== "object") return undefined;
	const result: Record<string, SessionMetadataValue> = {};
	for (const [key, item] of Object.entries(value)) {
		if (Object.hasOwn(CONTENT_KEYS, key.toLowerCase())) continue;
		const safe = metadataValue(item, depth + 1);
		if (safe !== undefined)
			Object.defineProperty(result, key, { value: safe, enumerable: true, configurable: true, writable: true });
	}
	return result;
}
function supervisorMetadataValue(field: string, value: unknown): SessionMetadataValue | undefined {
	if (!SUPERVISOR_FIELDS.includes(field)) return undefined;
	if (field === "supervisor_only") return typeof value === "boolean" ? value : undefined;
	if (field === "supervisor_job_ids" || field === "model_selectors")
		return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
	return typeof value === "string" ? value : undefined;
}

function projectedMetadata<K extends string>(
	rows: SessionRow[],
	fields: readonly K[],
	avOnly = false,
): Partial<Record<K, SessionMetadataValue>> & Record<string, SessionMetadataValue> {
	const result: Partial<Record<K, SessionMetadataValue>> & Record<string, SessionMetadataValue> = {};
	for (const row of rows) {
		if (avOnly && row.origin !== "agentsview") continue;
		const raw = object(row.metadata_json);
		for (const field of fields) {
			if (Object.hasOwn(result, field)) continue;
			if (row.origin === "supervisor" && rows[0]?.origin !== "supervisor" && field === "transcript_fidelity")
				continue;
			const value =
				row.origin === "supervisor" ? supervisorMetadataValue(field, raw[field]) : metadataValue(raw[field]);
			if (value !== undefined && value !== null)
				Object.defineProperty(result, field, { value, enumerable: true, configurable: true, writable: true });
		}
	}
	return result;
}

function emptyUsage(): UnifiedSessionUsage {
	return {
		requests: 0,
		successfulRequests: 0,
		failedRequests: 0,
		abortedRequests: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheReadTokens: 0,
		totalCacheWriteTokens: 0,
		totalTokens: 0,
		totalCost: 0,
		pricedRequests: 0,
		unpricedRequests: 0,
		freeRequests: 0,
		noUsageRequests: 0,
		estimatedRequests: 0,
		unknownTokenRequests: 0,
		costProvenance: {
			source: 0,
			"catalog-public": 0,
			"catalog-gateway": 0,
			"catalog-free": 0,
			"no-usage": 0,
			"non-billable": 0,
			unpriced: 0,
		},
	};
}

function requestWhere(
	options: SessionQueryOptions,
	source = "m.source",
	route = "m.route",
	model = "m.model",
	provider = "m.provider",
	time = "m.timestamp",
): { sql: string; params: (string | number)[] } {
	const predicate = sourcePredicate(source, route);
	const parts = [predicate.sql];
	const params: (string | number)[] = [...predicate.params];
	if (options.cutoff !== null && options.cutoff !== undefined) {
		parts.push(`${time} >= ?`);
		params.push(options.cutoff);
	}
	for (const [column, values] of [
		[model, options.models],
		[provider, options.providers],
	] as const) {
		if (!values) continue;
		parts.push(values.length ? `${column} IN (${values.map(() => "?").join(",")})` : "0");
		params.push(...values);
	}
	return { sql: parts.join(" AND "), params };
}
function provenanceSql(prefix: string): string {
	return `CASE WHEN ${prefix}cost_unpriced = 1 THEN 'unpriced'
		WHEN ${prefix}cost_provenance IN ('source','catalog-public','catalog-gateway','catalog-free','no-usage','non-billable') THEN ${prefix}cost_provenance
		WHEN ${prefix}tokens_known = 1 AND ${prefix}total_tokens = 0 AND ${prefix}cost_total <= 0 THEN 'no-usage' ELSE 'source' END`;
}

function buildSessionSnapshot(database: Database, options: SessionQueryOptions): SessionSnapshot {
	const rows = database
		.query(`SELECT session_file, session_id, source, origin,
		LOWER(COALESCE(NULLIF(host, ''), NULLIF(machine, ''), CASE WHEN origin = 'supervisor' THEN 'unknown' ELSE 'local' END)) AS host, machine,
		agent, agent_name, parent_session_id, title, cwd, git_root, git_remote, project_id, project_name, started_at, ended_at, metadata_json
		FROM source_sessions WHERE NOT (origin = 'gateway' AND session_id = 'gateway:' || substr(session_file, 9))`)
		.all() as SessionRow[];
	const groups = new Map<string, SessionRow[]>();
	for (const row of rows) {
		const group = groups.get(row.session_id);
		if (group) group.push(row);
		else groups.set(row.session_id, [row]);
	}
	const parsed = new WeakMap<SessionRow, Record<string, unknown>>();
	const metadataOf = (row: SessionRow): Record<string, unknown> => {
		const known = parsed.get(row);
		if (known) return known;
		const value = object(row.metadata_json);
		parsed.set(row, value);
		return value;
	};
	const projects = new Map<string, UnifiedSessionSummary["project"]>();
	const inferenceAliases = new Map<string, Map<string, UnifiedSessionSummary["project"]>>();
	for (const [id, aliases] of groups) {
		aliases.sort((a, b) => PRECEDENCE[a.origin] - PRECEDENCE[b.origin] || compare(a.session_file, b.session_file));
		const winner = aliases[0]!;
		const first = <K extends keyof SessionRow>(key: K): SessionRow[K] | null =>
			aliases.find(
				row =>
					(row.origin !== "supervisor" || row === winner || key === "cwd" || key === "title") &&
					row[key] !== null &&
					row[key] !== "",
			)?.[key] ?? null;
		const project = canonicalProject({
			host: winner.host,
			cwd: first("cwd"),
			gitRoot: first("git_root"),
			gitRemote: first("git_remote"),
		});
		// Root-alias resolution may know the repository identity without observing
		// a remote or git root on this session. Preserve that distinction.
		if (!project.gitRemote) {
			const mapped = aliases.find(row => row.project_id?.startsWith("git:"));
			if (mapped) {
				project.id = mapped.project_id;
				project.name = mapped.project_name;
			}
		}
		if (!project.id) {
			const explicitId = first("project_id");
			if (explicitId?.startsWith("inference:")) project.id = explicitId;
		}
		projects.set(id, project);
		if (!project.id || project.id.startsWith("inference:")) continue;
		for (const row of aliases) {
			if (row.origin === "supervisor") continue;
			const metadata = metadataOf(row);
			const observed = metadata.inference_project;
			const remoteAlias = inferenceProjectIdForRemote(row.git_remote);
			for (const alias of new Set([typeof observed === "string" ? observed : null, remoteAlias])) {
				if (!alias || alias === "global" || alias.length > 256 || /[\u0000-\u001f]/u.test(alias)) continue;
				const key = JSON.stringify([project.gitRemote ? "*" : winner.host, alias]);
				let known = inferenceAliases.get(key);
				if (!known) {
					known = new Map();
					inferenceAliases.set(key, known);
				}
				known.set(project.id, project);
			}
		}
	}
	for (const [id, aliases] of groups) {
		const project = projects.get(id)!;
		if (project.id && !project.id.startsWith("inference:")) continue;
		const candidates = new Map<string, UnifiedSessionSummary["project"]>();
		for (const row of aliases) {
			if (row.origin === "supervisor") continue;
			const raw = metadataOf(row).inference_project;
			const alias =
				typeof raw === "string" ? raw : row.project_id?.startsWith("inference:") ? row.project_id.slice(10) : null;
			if (!alias || alias === "global" || alias.length > 256 || /[\u0000-\u001f]/u.test(alias)) continue;
			for (const key of [JSON.stringify([aliases[0]!.host, alias]), JSON.stringify(["*", alias])]) {
				for (const [projectId, known] of inferenceAliases.get(key) ?? []) candidates.set(projectId, known);
			}
		}
		if (candidates.size === 1) {
			const known = candidates.values().next().value!;
			projects.set(id, { ...known, cwd: project.cwd, gitRoot: project.gitRoot });
		}
	}
	const where = requestWhere(options);
	const provenance = provenanceSql("m.");
	const usageRows = database
		.query(`SELECT s.session_id AS sessionId, COUNT(*) AS requests,
		SUM(CASE WHEN m.stop_reason NOT IN ('error','aborted') THEN 1 ELSE 0 END) AS successfulRequests,
		SUM(CASE WHEN m.stop_reason = 'error' THEN 1 ELSE 0 END) AS failedRequests,
		SUM(CASE WHEN m.stop_reason = 'aborted' THEN 1 ELSE 0 END) AS abortedRequests,
		SUM(m.input_tokens) AS totalInputTokens, SUM(m.output_tokens) AS totalOutputTokens,
		SUM(m.cache_read_tokens) AS totalCacheReadTokens, SUM(m.cache_write_tokens) AS totalCacheWriteTokens,
		SUM(m.total_tokens) AS totalTokens, TOTAL(m.cost_total) AS totalCost,
		SUM(CASE WHEN m.cost_unpriced = 1 THEN 0 ELSE 1 END) AS pricedRequests,
		SUM(CASE WHEN m.cost_unpriced = 1 THEN 1 ELSE 0 END) AS unpricedRequests,
		SUM(CASE WHEN (${provenance}) = 'catalog-free' THEN 1 ELSE 0 END) AS freeRequests,
		SUM(CASE WHEN (${provenance}) = 'no-usage' THEN 1 ELSE 0 END) AS noUsageRequests,
		SUM(CASE WHEN m.estimated = 1 THEN 1 ELSE 0 END) AS estimatedRequests,
		SUM(CASE WHEN m.tokens_known = 0 THEN 1 ELSE 0 END) AS unknownTokenRequests,
		${PROVENANCES.map((value, index) => `SUM(CASE WHEN (${provenance}) = '${value}' THEN 1 ELSE 0 END) AS provenance${index}`).join(",")},
		MIN(m.timestamp) AS firstTimestamp, MAX(m.timestamp) AS lastTimestamp,
		json_group_array(DISTINCT m.model) AS models, json_group_array(DISTINCT m.provider) AS providers,
		json_group_array(DISTINCT m.route) AS routes, json_group_array(DISTINCT m.source) AS sources
		FROM messages m JOIN source_sessions s ON s.session_file = m.session_file WHERE ${where.sql} GROUP BY s.session_id`)
		.all(...where.params) as (UsageRow & Record<string, number>)[];
	const usage = new Map(usageRows.map(row => [row.sessionId, row]));
	const toolWhere = requestWhere(
		options,
		"COALESCE(m.source,s.source)",
		"COALESCE(m.route,'direct')",
		"COALESCE(m.model,t.model)",
		"COALESCE(m.provider,t.provider)",
		"t.timestamp",
	);
	if (options.tools) {
		toolWhere.sql += ` AND t.tool_name IN (${options.tools.map(() => "?").join(",")})`;
		toolWhere.params.push(...options.tools);
	}
	const toolRows = database
		.query(`SELECT s.session_id AS sessionId, t.tool_name AS tool, COUNT(*) AS calls,
		SUM(CASE WHEN t.is_error = 1 THEN 1 ELSE 0 END) AS errors,
		SUM(CASE WHEN t.result_chars IS NULL AND t.is_error IS NULL THEN 1 ELSE 0 END) AS pending,
		SUM(t.duration_ms) AS duration FROM tool_calls t JOIN source_sessions s ON s.session_file = t.session_file
		LEFT JOIN messages m ON m.session_file = t.session_file AND m.entry_id = t.entry_id
		WHERE ${toolWhere.sql} GROUP BY s.session_id, t.tool_name ORDER BY calls DESC, t.tool_name`)
		.all(...toolWhere.params) as ToolRow[];
	const tools = new Map<string, UnifiedSessionToolSummary[]>();
	for (const { sessionId, ...tool } of toolRows) {
		const group = tools.get(sessionId);
		if (group) group.push(tool);
		else tools.set(sessionId, [tool]);
	}
	const candidates: SessionCandidate[] = [];
	const sources = currentSourceFilter();
	const hasRequestFilter =
		options.models !== undefined || options.providers !== undefined || currentRouteFilter() !== null;
	for (const [id, aliases] of groups) {
		const winner = aliases[0]!;
		const first = <K extends keyof SessionRow>(key: K): SessionRow[K] | null =>
			aliases.find(
				row =>
					(row.origin !== "supervisor" || row === winner || key === "cwd" || key === "title") &&
					row[key] !== null &&
					row[key] !== "",
			)?.[key] ?? null;
		const counts = usage.get(id);
		if (!counts && (hasRequestFilter || (sources !== null && !sources.includes(winner.source)))) continue;
		const start = first("started_at") ?? counts?.firstTimestamp ?? null;
		const end = first("ended_at") ?? counts?.lastTimestamp ?? null;
		if (
			!counts &&
			options.cutoff !== null &&
			options.cutoff !== undefined &&
			(end ?? start ?? -Infinity) < options.cutoff
		)
			continue;
		const agentName = first("agent_name");
		// Rows stored before the title rules may hold a harness preamble: prefer any
		// alias's real title, then a subagent's task name from its transcript file.
		const subagent = aliases.some(row => row.parent_session_id);
		const title =
			deriveSessionTitle({
				recorded: aliases.map(row => row.title),
				taskName: subagent
					? (aliases
							.map(row => {
								const file = metadataOf(row).file_path;
								return subagentTaskName(typeof file === "string" ? file : row.session_file);
							})
							.find(Boolean) ?? null)
					: null,
			}) ?? first("title");
		const project = projects.get(id)!;
		const usageTotals = emptyUsage();
		if (counts) {
			for (const key of USAGE_TOTALS) usageTotals[key] = counts[key];
			for (let index = 0; index < PROVENANCES.length; index++)
				usageTotals.costProvenance[PROVENANCES[index]!] = counts[`provenance${index}`] ?? 0;
		}
		const sessionTools = tools.get(id) ?? [];
		if (options.tools && sessionTools.length === 0) continue;
		candidates.push({
			id,
			host: winner.host,
			title,
			project,
			startedAt: start,
			endedAt: end,
			duration: start !== null && end !== null ? Math.max(0, end - start) : null,
			totalTokens: usageTotals.totalTokens,
			totalCost: usageTotals.totalCost,
			requests: usageTotals.requests,
			toolErrors: sessionTools.reduce((sum, tool) => sum + tool.errors, 0),
			toolCalls: sessionTools.reduce((sum, tool) => sum + tool.calls, 0),
			usage: usageTotals,
			winner,
			aliases,
			counts,
			agentName,
			sessionTools,
		});
	}
	return { database, candidates, tools, projects };
}

/** Snapshots for the most recent SQL scopes; each is reused only for the same connection and database version. */
const SNAPSHOT_SCOPES = 2;
const snapshots = new Map<string, { database: Database; version: string; snapshot: SessionSnapshot }>();

/** `data_version` moves for commits by other processes; `total_changes()` covers this connection's writes. */
function databaseVersion(database: Database): string {
	const changes = database.query<{ n: number }, []>("SELECT total_changes() AS n").get()?.n;
	return `${getDataVersion()}:${changes}`;
}

async function sessionSnapshot(options: SessionQueryOptions): Promise<SessionSnapshot> {
	const database = await initDb();
	const key = JSON.stringify([
		options.cutoff ?? null,
		options.models ?? null,
		options.providers ?? null,
		options.tools ?? null,
		currentSourceFilter(),
		currentRouteFilter(),
	]);
	const version = databaseVersion(database);
	const cached = snapshots.get(key);
	if (cached?.database === database && cached.version === version) {
		// Refresh recency so the scope that is actually in use is not the one evicted.
		snapshots.delete(key);
		snapshots.set(key, cached);
		return cached.snapshot;
	}
	const snapshot = buildSessionSnapshot(database, options);
	snapshots.delete(key);
	snapshots.set(key, { database, version, snapshot });
	if (snapshots.size > SNAPSHOT_SCOPES) snapshots.delete(snapshots.keys().next().value!);
	return snapshot;
}

/** Filters that do not change the snapshot run per request, so host, agent, search and project changes reuse one scan. */
function matchesRequest(candidate: SessionCandidate, options: SessionQueryOptions): boolean {
	const { winner, agentName, title, project } = candidate;
	if (options.hosts && !options.hosts.includes(winner.host)) return false;
	if (options.agents && !options.agents.includes(winner.agent) && !(agentName && options.agents.includes(agentName)))
		return false;
	if (options.q && !title?.toLowerCase().includes(options.q.toLowerCase())) return false;
	return !options.project || (options.project === "unknown" ? project.id === null : project.id === options.project);
}

async function sessionData(options: SessionQueryOptions): Promise<SessionSnapshot> {
	const snapshot = await sessionSnapshot(options);
	return { ...snapshot, candidates: snapshot.candidates.filter(candidate => matchesRequest(candidate, options)) };
}

function page<T>(items: T[], limit = 50, offset = 0): StatsPage<T> {
	return {
		items: items.slice(offset, offset + limit),
		total: items.length,
		limit,
		offset,
		hasMore: offset + limit < items.length,
	};
}
function sortValue(item: SortableSession | UnifiedProjectSummary, key: string): string | number | null {
	switch (key) {
		case "tokens":
			return item.totalTokens;
		case "cost":
			return item.totalCost;
		case "name":
			return item.project.name;
		case "sessions":
			return "sessions" in item ? item.sessions : null;
		case "title":
			return "title" in item ? item.title : null;
		case "startedAt":
			return item.startedAt;
		case "endedAt":
			return item.endedAt;
		case "duration":
			return item.duration;
		case "requests":
			return item.requests;
		case "toolErrors":
			return item.toolErrors;
		default:
			return null;
	}
}
function sorted<T extends SortableSession | UnifiedProjectSummary>(
	items: T[],
	options: SessionQueryOptions,
	defaultSort: string,
): T[] {
	const direction = options.order === "asc" ? 1 : -1;
	return items.sort((a, b) => {
		const av = sortValue(a, options.sort ?? defaultSort),
			bv = sortValue(b, options.sort ?? defaultSort);
		// Unknown timestamps/names sort last in either direction.
		if (av === null && bv !== null) return 1;
		if (bv === null && av !== null) return -1;
		const value = av !== null && bv !== null ? compare(av, bv) * direction : 0;
		return (
			value ||
			compare(
				"id" in a ? `${a.id}\0${a.host}` : (a.project.id ?? ""),
				"id" in b ? `${b.id}\0${b.host}` : (b.project.id ?? ""),
			)
		);
	});
}

/** Builds the public summary for one returned session; metadata is projected here, not for every candidate. */
function summarize(candidate: SessionCandidate): UnifiedSessionSummary {
	const { id, winner, aliases, counts, agentName, title, project, startedAt, endedAt } = candidate;
	const av = projectedMetadata(aliases, AV_FIELDS, true);
	const metadata = projectedMetadata(aliases, CORRELATION_FIELDS);
	if (winner.origin !== "supervisor") delete metadata.supervisor_only;
	const parentSessionId =
		winner.parent_session_id ??
		(metadata.root_session_id === id
			? null
			: (aliases.find(row => row.origin === "supervisor" && row.parent_session_id)?.parent_session_id ?? null));
	const lastActivity = Math.max(endedAt ?? -Infinity, counts?.lastTimestamp ?? -Infinity);
	return {
		...candidate.usage,
		id,
		source: winner.source,
		sources: strings(counts?.sources) as StatsSource[],
		origin: winner.origin,
		origins: [...new Set(aliases.map(row => row.origin))],
		host: winner.host,
		agent: winner.agent,
		agentName,
		parentSessionId,
		title,
		project,
		startedAt,
		endedAt,
		duration: candidate.duration,
		lastActivityAt: lastActivity === -Infinity ? null : lastActivity,
		models: strings(counts?.models),
		providers: strings(counts?.providers),
		routes: strings(counts?.routes),
		toolCalls: candidate.toolCalls,
		toolErrors: candidate.toolErrors,
		outcome: av.outcome ?? null,
		health: {
			score: typeof av.health_score === "number" ? av.health_score : null,
			grade: typeof av.health_grade === "string" ? av.health_grade : null,
		},
		agentsView: aliases.some(row => row.origin === "agentsview") ? av : null,
		metadata,
	};
}

export async function getUnifiedSessions(options: SessionQueryOptions = {}): Promise<UnifiedSessionsStats> {
	const { candidates } = await sessionData(options);
	const result = page(sorted(candidates, options, "startedAt"), options.limit, options.offset);
	return { ...result, items: result.items.map(summarize) };
}

export async function getUnifiedProjects(options: SessionQueryOptions = {}): Promise<UnifiedProjectsStats> {
	const { database, candidates, projects: projectFacts } = await sessionData(options);
	const sessions = candidates.map(summarize);
	const where = requestWhere(options);
	const modelRows = database
		.query(`SELECT s.session_id AS sessionId, m.model AS model, COUNT(*) AS requests
		FROM messages m JOIN source_sessions s ON s.session_file = m.session_file
		WHERE ${where.sql} GROUP BY s.session_id, m.model`)
		.all(...where.params) as { sessionId: string; model: string; requests: number }[];
	const sessionModels = new Map<string, { model: string; requests: number }[]>();
	for (const { sessionId, ...row } of modelRows) {
		const group = sessionModels.get(sessionId);
		if (group) group.push(row);
		else sessionModels.set(sessionId, [row]);
	}
	const projects = new Map<string | null, UnifiedProjectSummary>();
	const modelRequests = new Map<UnifiedProjectSummary, Map<string, number>>();
	for (const session of sessions) {
		let project = projects.get(session.project.id);
		if (!project) {
			project = {
				...emptyUsage(),
				project: { ...session.project },
				sessions: 0,
				rootSessions: 0,
				subagentSessions: 0,
				hosts: [],
				cwds: [],
				gitRoots: [],
				sources: [],
				agents: [],
				models: [],
				topModels: [],
				providers: [],
				routes: [],
				startedAt: null,
				endedAt: null,
				duration: 0,
				toolCalls: 0,
				toolErrors: 0,
			};
			projects.set(session.project.id, project);
			modelRequests.set(project, new Map());
		}
		const tally = modelRequests.get(project)!;
		for (const { model, requests } of sessionModels.get(session.id) ?? [])
			tally.set(model, (tally.get(model) ?? 0) + requests);
		for (const key of USAGE_TOTALS) project[key] += session[key];
		for (const provenance of PROVENANCES) project.costProvenance[provenance] += session.costProvenance[provenance];
		project.sessions++;
		if (session.parentSessionId) project.subagentSessions++;
		else project.rootSessions++;
		project.hosts.push(session.host);
		if (session.project.cwd) project.cwds.push(session.project.cwd);
		if (session.project.gitRoot) project.gitRoots.push(session.project.gitRoot);
		project.sources.push(...(session.sources.length ? session.sources : [session.source]));
		project.agents.push(session.agent);
		project.models.push(...session.models);
		project.providers.push(...session.providers);
		project.routes.push(...session.routes);
		if (session.startedAt !== null) project.startedAt = Math.min(project.startedAt ?? Infinity, session.startedAt);
		if (session.endedAt !== null) project.endedAt = Math.max(project.endedAt ?? -Infinity, session.endedAt);
		project.duration += session.duration ?? 0;
		project.toolCalls += session.toolCalls;
		project.toolErrors += session.toolErrors;
	}
	// Repository facts are independent of request/title filters; an anchor need
	// not contribute usage to this page to describe a known shared repository.
	for (const fact of projectFacts.values()) {
		if (!fact.id || !fact.gitRemote) continue;
		const project = projects.get(fact.id);
		if (project) {
			project.project.gitRemote ??= fact.gitRemote;
			project.project.name ??= fact.name;
		}
	}
	for (const project of projects.values()) {
		for (const key of ["hosts", "cwds", "gitRoots", "agents", "models", "providers", "routes"] as const)
			project[key] = [...new Set(project[key])].sort(compare);
		project.sources = [...new Set(project.sources)].sort(compare);
		project.topModels = [...modelRequests.get(project)!]
			.map(([model, requests]) => ({ model, requests }))
			.sort((a, b) => b.requests - a.requests || compare(a.model, b.model))
			.slice(0, 5);
		// A remote identity may have multiple checkouts; no arbitrary checkout becomes canonical.
		project.project.cwd = project.cwds.length === 1 ? project.cwds[0]! : null;
		project.project.gitRoot = project.gitRoots.length === 1 ? project.gitRoots[0]! : null;
	}
	return page(sorted([...projects.values()], options, "cost"), options.limit, options.offset);
}

function tree(
	root: UnifiedSessionSummary,
	sessions: UnifiedSessionSummary[],
): { root: UnifiedSessionTreeNode; cycles: string[] } {
	const children = new Map<string, UnifiedSessionSummary[]>();
	for (const session of sessions) {
		if (!session.parentSessionId) continue;
		const group = children.get(session.parentSessionId);
		if (group) group.push(session);
		else children.set(session.parentSessionId, [session]);
	}
	for (const group of children.values())
		group.sort((a, b) => compare(a.startedAt ?? Infinity, b.startedAt ?? Infinity) || compare(a.id, b.id));
	const result: UnifiedSessionTreeNode = { session: root, children: [] };
	const queue = [result],
		seen = new Set([root.id]),
		cycles = new Set<string>();
	for (let index = 0; index < queue.length; index++) {
		const parent = queue[index]!;
		for (const session of children.get(parent.session.id) ?? []) {
			if (seen.has(session.id)) {
				cycles.add(session.id);
				continue;
			}
			seen.add(session.id);
			const node = { session, children: [] };
			parent.children.push(node);
			queue.push(node);
		}
	}
	return { root: result, cycles: [...cycles].sort(compare) };
}

export async function getUnifiedSessionDetail(
	id: string,
	options: SessionQueryOptions = {},
): Promise<UnifiedSessionDetail | null> {
	if (!id || id.length > 4096 || /[\u0000-\u001f]/u.test(id)) throw new SessionQueryError("Invalid session id.");
	const { database, candidates, tools } = await sessionData(options);
	const sessions = candidates.map(summarize);
	const normalizedId = id.startsWith("omp:") ? id.slice(4) : id;
	const session = sessions.find(item => item.id === normalizedId);
	if (!session) return null;
	const where = requestWhere(options);
	const requestFrom = `FROM messages m JOIN source_sessions s ON s.session_file = m.session_file WHERE s.session_id = ? AND ${where.sql}`;
	const requestParams = [normalizedId, ...where.params];
	const requestCount = database.query(`SELECT COUNT(*) AS total ${requestFrom}`).get(...requestParams) as {
		total: number;
	};
	const requestTotal = requestCount.total;
	const requestLimit = options.requestLimit ?? options.limit ?? 50,
		requestOffset = options.requestOffset ?? options.offset ?? 0;
	const requests = database
		.query(`SELECT m.id, m.entry_id AS entryId, m.source, m.timestamp, m.duration, m.ttft, m.model, m.model_selector AS modelSelector, m.provider, m.route,
		m.agent_type AS agentType, m.service_tier AS serviceTier, m.stop_reason AS stopReason, m.estimated, m.tokens_known AS tokensKnown,
		m.input_tokens AS totalInputTokens, m.output_tokens AS totalOutputTokens, m.cache_read_tokens AS totalCacheReadTokens,
		m.cache_write_tokens AS totalCacheWriteTokens, m.total_tokens AS totalTokens, m.cost_total AS totalCost,
		${provenanceSql("m.")} AS costProvenance, m.pricing_reason AS pricingReason, m.cost_unpriced AS unpriced,
		m.gateway_request_id AS gatewayRequestId, m.gateway_request_ids AS gatewayRequestIds
		${requestFrom} ORDER BY m.timestamp DESC, m.id DESC LIMIT ? OFFSET ?`)
		.all(...requestParams, requestLimit, requestOffset) as (Omit<
		UnifiedSessionRequest,
		"estimated" | "tokensKnown" | "unpriced" | "gatewayRequestIds"
	> & {
		estimated: number;
		tokensKnown: number;
		unpriced: number;
		gatewayRequestId: string | null;
		gatewayRequestIds: string | null;
	})[];
	const gatewayWhere = requestWhere(
		options,
		"COALESCE(linked.source,retry.source,promoted.source,'gateway')",
		"COALESCE(linked.route,retry.route,promoted.route,g.route)",
		"COALESCE(linked.model,retry.model,promoted.model,g.model)",
		"COALESCE(linked.provider,retry.provider,promoted.provider,g.provider)",
		"g.timestamp",
	);
	const gatewayFrom = `FROM gateway_requests g
		LEFT JOIN messages linked ON linked.id = g.linked_message_id LEFT JOIN source_sessions ls ON ls.session_file = linked.session_file
		LEFT JOIN messages retry ON retry.id = g.retry_message_id LEFT JOIN source_sessions rs ON rs.session_file = retry.session_file
		LEFT JOIN messages promoted ON promoted.id = g.promoted_message_id LEFT JOIN source_sessions ps ON ps.session_file = promoted.session_file
		WHERE (ls.session_id = ? OR rs.session_id = ? OR ps.session_id = ? OR
			(g.linked_message_id IS NULL AND g.retry_message_id IS NULL AND g.promoted_message_id IS NULL AND g.session_id IN (?, ?) AND LOWER(COALESCE(g.host,'local')) = ?))
		AND ${gatewayWhere.sql}`;
	const gatewayParams = [
		normalizedId,
		normalizedId,
		normalizedId,
		normalizedId,
		`omp:${normalizedId}`,
		session.host,
		...gatewayWhere.params,
	];
	const gatewayCount = database.query(`SELECT COUNT(*) AS total ${gatewayFrom}`).get(...gatewayParams) as {
		total: number;
	};
	const gatewayTotal = gatewayCount.total;
	const gatewayLimit = options.gatewayLimit ?? 50,
		gatewayOffset = options.gatewayOffset ?? 0;
	const gateway = database
		.query(`SELECT g.source_id AS id, g.timestamp,
		COALESCE(linked.source,retry.source,promoted.source,'gateway') AS source,
		g.model, g.provider, g.route, g.status, g.stop_reason AS stopReason, g.accounting_status AS accountingStatus,
		g.request_class AS requestClass, g.linked_message_id AS linkedMessageId, g.retry_message_id AS retryMessageId,
		g.promoted_message_id AS promotedMessageId, g.session_id AS sessionId, g.parent_session_id AS parentSessionId,
		g.host, g.agent_name AS agentName, g.project, g.purpose, g.prompt_tokens AS inputTokens, g.completion_tokens AS outputTokens,
		g.cache_read_tokens AS cacheReadTokens, g.cache_write_tokens AS cacheWriteTokens, g.total_tokens AS totalTokens,
		g.cost, g.latency, g.upstream_latency AS upstreamLatency, g.number_of_retries AS retries, g.fallback_index AS fallbackIndex
		${gatewayFrom} ORDER BY g.timestamp DESC, g.source_id LIMIT ? OFFSET ?`)
		.all(...gatewayParams, gatewayLimit, gatewayOffset) as Omit<UnifiedSessionGatewayObservation, "additive">[];
	const subagents = tree(session, sessions);
	return {
		session,
		subagentTree: subagents.root,
		cycleSessionIds: subagents.cycles,
		requests: {
			items: requests.map(({ gatewayRequestId, gatewayRequestIds, ...request }) => ({
				...request,
				estimated: request.estimated === 1,
				tokensKnown: request.tokensKnown === 1,
				unpriced: request.unpriced === 1,
				gatewayRequestIds: [
					...new Set([...(gatewayRequestId ? [gatewayRequestId] : []), ...strings(gatewayRequestIds)]),
				],
			})),
			total: requestTotal,
			limit: requestLimit,
			offset: requestOffset,
			hasMore: requestOffset + requestLimit < requestTotal,
		},
		tools: tools.get(normalizedId) ?? [],
		gateway: {
			additive: false,
			items: gateway.map(row => ({ ...row, additive: false })),
			total: gatewayTotal,
			limit: gatewayLimit,
			offset: gatewayOffset,
			hasMore: gatewayOffset + gatewayLimit < gatewayTotal,
		},
	};
}
