import { ArrowDown, ArrowUp, GitFork, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getModelDashboardStats, getUnifiedProjects, getUnifiedSessions } from "../api";
import { formatAgo, formatCompact, formatElapsed, formatInteger, formatTimestamp } from "../data/formatters";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import { formatRoute } from "../data/routes";
import {
	EMPTY_LIST_QUERY,
	effectiveSort,
	hasListFilters,
	type ListQuery,
	type ListScope,
	SESSION_PAGE_SIZE,
	SESSION_SORTS,
} from "../data/session-query";
import { describeSources } from "../data/sources";
import { healthTone, projectLabel, sessionAgentLabel } from "../data/sessions";
import { promptBreakdownTitle, sumPromptTokens } from "../data/view-models";
import type { UnifiedSessionSort, UnifiedSessionSummary } from "../types";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	LabelCell,
	PageHeader,
	Pager,
	QueryView,
	SearchInput,
	SourceTag,
	Table,
	TableSkeleton,
	UsageCost,
} from "../ui";
import "./sessions.css";

export interface SessionsRouteProps {
	active: boolean;
	scope: ListScope;
	list: ListQuery;
	onListChange: (list: ListQuery) => void;
	selectedSessionId: string | null;
	onOpenSession: (id: string) => void;
}

/** Projects sampled for the project and agent filter choices, busiest first. */
const OPTION_SAMPLE = 200;
const SORT_LABELS: Record<UnifiedSessionSort, string> = {
	startedAt: "Started",
	endedAt: "Ended",
	duration: "Duration",
	requests: "Requests",
	tokens: "Tokens",
	cost: "Cost",
	title: "Title",
	toolErrors: "Tool errors",
};

/** Title search waits for typing to pause before it reaches the URL and server. */
const SEARCH_DEBOUNCE_MS = 300;

export function SessionsRoute({
	active,
	scope,
	list,
	onListChange,
	selectedSessionId,
	onOpenSession,
}: SessionsRouteProps) {
	const { range, sources, route, host } = scope;
	const sessions = useQuery(
		["unified-sessions", range, sources, route, host, list],
		({ signal }) => getUnifiedSessions({ range, sources, route, host }, list, signal),
		{ enabled: active },
	);
	// Filter choices: projects/agents from project rollups, providers/models from the model aggregates.
	const projects = useQuery(
		["scope-hosts", range, sources, route],
		({ signal }) =>
			getUnifiedProjects(
				{ range, sources, route, host: null },
				{ ...EMPTY_LIST_QUERY, sort: "sessions" },
				signal,
				OPTION_SAMPLE,
			),
		{ enabled: active },
	);
	const models = useQuery(
		["models", range, sources, route],
		({ signal }) => getModelDashboardStats(range, sources, route, signal),
		{ enabled: active },
	);
	const meta = rangeMeta(range);
	const update = (patch: Partial<ListQuery>) => onListChange({ ...list, page: 1, ...patch });

	const choices = useMemo(() => {
		const projectNames = new Map<string, string>();
		const agents = new Set<string>();
		for (const item of projects.data?.items ?? []) {
			if (item.project.id) projectNames.set(item.project.id, projectLabel(item.project));
			for (const agent of item.agents) agents.add(agent);
		}
		const providers = new Set<string>();
		const modelNames = new Set<string>();
		for (const row of models.data?.byModel ?? []) {
			providers.add(row.provider);
			modelNames.add(row.model);
		}
		// A selection stays choosable (and clearable) after the data in view stops containing it.
		if (list.project && list.project !== "unknown" && !projectNames.has(list.project))
			projectNames.set(list.project, list.project);
		if (list.agent) agents.add(list.agent);
		if (list.provider) providers.add(list.provider);
		if (list.model) modelNames.add(list.model);
		return {
			projects: [...projectNames].sort((a, b) => a[1].localeCompare(b[1])),
			agents: [...agents].sort(),
			providers: [...providers].sort(),
			models: [...modelNames].sort(),
		};
	}, [projects.data, models.data, list.project, list.agent, list.provider, list.model]);

	const [search, setSearch] = useState(list.q ?? "");
	useEffect(() => setSearch(list.q ?? ""), [list.q]);
	useEffect(() => {
		const next = search.trim() || null;
		if (next === list.q) return;
		const timer = setTimeout(() => onListChange({ ...list, q: next, page: 1 }), SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [search, list, onListChange]);

	const sort = effectiveSort("sessions", list);
	const columns = useMemo(() => sessionColumns(), []);
	const scopeLabel = [
		sources === null ? null : `from ${describeSources(sources)}`,
		host === null ? null : `on ${host}`,
		route === null ? null : `via ${formatRoute(route)}`,
	]
		.filter(Boolean)
		.join(" ");

	return (
		<div className="page">
			<PageHeader
				title="Sessions"
				description={`Every session ${scopeLabel ? `${scopeLabel} ` : ""}active in ${meta.windowLabel}, across hosts and sources. A subagent's usage stays on its own row; open a session for its subagents, requests and tools.`}
			/>

			<Card
				index={1}
				title="Sessions"
				description={
					sessions.data
						? `${formatInteger(sessions.data.total)} session${sessions.data.total === 1 ? "" : "s"}${list.tool ? ` that called ${list.tool}` : ""}`
						: "Loading sessions…"
				}
				flush
				stale={sessions.stale}
				footer={
					sessions.data && sessions.data.total > 0 ? (
						<Pager
							page={list.page}
							pageSize={SESSION_PAGE_SIZE}
							total={sessions.data.total}
							noun="sessions"
							disabled={sessions.stale}
							onPage={page => onListChange({ ...list, page })}
						/>
					) : undefined
				}
			>
				<div className="list-filters">
					<SearchInput value={search} onChange={setSearch} placeholder="Search titles…" width={220} />
					<FilterSelect
						label="Project"
						allLabel="All projects"
						value={list.project}
						onChange={project => update({ project })}
						options={[
							...choices.projects.map(([id, name]) => ({ value: id, label: name })),
							{ value: "unknown", label: "Unknown project" },
						]}
					/>
					<FilterSelect
						label="Agent"
						allLabel="All agents"
						value={list.agent}
						onChange={agent => update({ agent })}
						options={choices.agents.map(value => ({ value, label: value }))}
					/>
					<FilterSelect
						label="Provider"
						allLabel="All providers"
						value={list.provider}
						onChange={provider => update({ provider })}
						options={choices.providers.map(value => ({ value, label: value }))}
					/>
					<FilterSelect
						label="Model"
						allLabel="All models"
						value={list.model}
						onChange={model => update({ model })}
						options={choices.models.map(value => ({ value, label: value }))}
					/>
					{list.tool !== null && (
						<button
							type="button"
							className="filter-chip"
							onClick={() => update({ tool: null })}
							title="Sessions that called this tool; tool counts cover only it"
						>
							tool <span className="mono">{list.tool}</span> <X size={12} />
						</button>
					)}
					{hasListFilters(list) && (
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-variant="ghost"
							onClick={() => onListChange({ ...EMPTY_LIST_QUERY, sort: list.sort, order: list.order })}
						>
							Clear filters
						</button>
					)}
					<span className="list-filters-sort">
						<select
							className="input filter-select"
							value={sort.sort}
							onChange={e => onListChange({ ...list, sort: e.target.value, page: 1 })}
							aria-label="Sort by"
							title="Sort by"
						>
							{SESSION_SORTS.map(key => (
								<option key={key} value={key}>
									Sort: {SORT_LABELS[key]}
								</option>
							))}
						</select>
						<button
							type="button"
							className="btn"
							data-size="sm"
							data-icon="true"
							onClick={() =>
								onListChange({
									...list,
									sort: sort.sort,
									order: sort.order === "desc" ? "asc" : "desc",
									page: 1,
								})
							}
							aria-label={
								sort.order === "desc" ? "Descending; switch to ascending" : "Ascending; switch to descending"
							}
							title={sort.order === "desc" ? "Descending" : "Ascending"}
						>
							{sort.order === "desc" ? <ArrowDown size={13} /> : <ArrowUp size={13} />}
						</button>
					</span>
				</div>
				<QueryView query={sessions} skeleton={<TableSkeleton rows={12} />}>
					{data => (
						<Table
							rows={data.items}
							rowKey={row => row.id}
							columns={columns}
							sortState={{ key: sort.sort, dir: sort.order }}
							onSortChange={next => onListChange({ ...list, sort: next.key, order: next.dir, page: 1 })}
							onRowClick={row => onOpenSession(row.id)}
							selectedKey={selectedSessionId}
							dense
							empty={
								<EmptyState
									title={`No sessions in ${meta.windowLabel}`}
									hint={
										hasListFilters(list) || host !== null || route !== null || sources !== null
											? "Clear a filter or pick a wider range."
											: "Pick a wider range in the top bar."
									}
								/>
							}
						/>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

interface FilterSelectProps {
	label: string;
	allLabel: string;
	value: string | null;
	onChange: (value: string | null) => void;
	options: readonly { value: string; label: string }[];
}

/** Compact select for one list dimension; the empty choice clears it. */
export function FilterSelect({ label, allLabel, value, onChange, options }: FilterSelectProps) {
	return (
		<select
			className="input filter-select"
			data-active={value !== null}
			value={value ?? ""}
			onChange={e => onChange(e.target.value || null)}
			aria-label={label}
			title={label}
		>
			<option value="">{allLabel}</option>
			{options.map(option => (
				<option key={option.value} value={option.value}>
					{option.label}
				</option>
			))}
		</select>
	);
}

function sessionColumns(): Column<UnifiedSessionSummary>[] {
	return [
		{
			key: "title",
			header: "Session",
			sortable: true,
			render: row => (
				<LabelCell
					lead={
						row.parentSessionId ? (
							<span className="sessions-subagent" title={`Subagent of ${row.parentSessionId}`}>
								<GitFork size={13} />
							</span>
						) : undefined
					}
					primary={
						<span className="sessions-title" title={row.title ?? row.id}>
							{row.title ?? <span className="dim mono">{row.id}</span>}
						</span>
					}
					secondary={
						<span
							className="mono"
							title={[row.project.id, row.project.cwd].filter(Boolean).join("\n") || "Unknown project"}
						>
							{row.host} · {sessionAgentLabel(row)} · {projectLabel(row.project)}
						</span>
					}
				/>
			),
		},
		{
			key: "source",
			header: "Source",
			render: row => (
				<span className="stack" style={{ gap: 0 }}>
					<SourceTag source={row.source} />
					<span className="cell-secondary" title={`Origins: ${row.origins.join(", ")}`}>
						{row.origin}
					</span>
				</span>
			),
		},
		{
			key: "startedAt",
			header: "Started",
			sortable: true,
			align: "right",
			title: "Start time, with the session's wall-clock duration under it",
			render: row => (
				<span className="stack" style={{ gap: 0, alignItems: "flex-end" }}>
					{row.startedAt === null ? (
						<span className="dim">–</span>
					) : (
						<span className="muted" title={formatTimestamp(row.startedAt)}>
							{formatAgo(row.startedAt)}
						</span>
					)}
					{row.duration !== null && <span className="cell-secondary num">{formatElapsed(row.duration)}</span>}
				</span>
			),
		},
		{
			key: "requests",
			header: "Requests",
			sortable: true,
			align: "right",
			render: row => (
				<span className="stack" style={{ gap: 0, alignItems: "flex-end" }}>
					<span className="num">{formatInteger(row.requests)}</span>
					{row.failedRequests > 0 && (
						<span className="cell-secondary num" title={`${formatInteger(row.abortedRequests)} aborted`}>
							{formatInteger(row.failedRequests)} failed
						</span>
					)}
				</span>
			),
		},
		{
			key: "tokens",
			header: "Tokens",
			sortable: true,
			align: "right",
			title: "Uncached input + cache reads + cache writes + output, with the total prompt under it",
			render: row => (
				<span className="stack" style={{ gap: 0, alignItems: "flex-end" }}>
					<span className="num" title={formatInteger(row.totalTokens)}>
						{formatCompact(row.totalTokens)}
					</span>
					<span className="cell-secondary num" title={promptBreakdownTitle(row)}>
						{formatCompact(sumPromptTokens(row))} prompt
					</span>
				</span>
			),
		},
		{
			key: "cost",
			header: "Cost",
			sortable: true,
			align: "right",
			title: "API-equivalent cost; hover a cell for its pricing provenance",
			render: row => <UsageCost usage={row} />,
		},
		{
			key: "models",
			header: "Models · routes",
			render: row => (
				<span className="stack" style={{ gap: 0 }}>
					<span className="mono truncate sessions-list" title={row.models.join("\n")}>
						{listPreview(row.models)}
					</span>
					<span
						className="cell-secondary mono truncate sessions-list"
						title={row.routes.map(formatRoute).join("\n")}
					>
						{listPreview(row.routes.map(formatRoute))}
					</span>
				</span>
			),
		},
		{
			key: "toolErrors",
			header: "Tool errors",
			sortable: true,
			align: "right",
			title: "Tool calls that returned an error, of all tool calls",
			render: row =>
				row.toolCalls === 0 ? (
					<span className="dim">–</span>
				) : (
					<span
						className="num"
						title={`${formatInteger(row.toolErrors)} of ${formatInteger(row.toolCalls)} tool calls failed`}
					>
						<span className={row.toolErrors > 0 ? "tone-bad" : "dim"}>{formatInteger(row.toolErrors)}</span>
						<span className="dim"> / {formatCompact(row.toolCalls)}</span>
					</span>
				),
		},
		{
			key: "outcome",
			header: "Outcome",
			title: "AgentsView outcome and health grade, where known",
			render: row => <SessionOutcome session={row} />,
		},
	];
}

/** Outcome word and health grade from AgentsView metadata; nothing is inferred when absent. */
export function SessionOutcome({ session }: { session: UnifiedSessionSummary }) {
	const outcome = typeof session.outcome === "string" && session.outcome !== "unknown" ? session.outcome : null;
	const { grade, score } = session.health;
	if (outcome === null && grade === null) return <span className="dim">–</span>;
	return (
		<span className="row" style={{ gap: 6 }}>
			{grade !== null && (
				<span title={score === null ? "Health grade" : `Health score ${score}`}>
					<Badge tone={healthTone(grade)} mono>
						{grade}
					</Badge>
				</span>
			)}
			{outcome !== null && <span className="muted">{outcome}</span>}
		</span>
	);
}

/** First entry plus a count of the rest ("gpt-6 +3"). */
function listPreview(values: readonly string[]): string {
	if (values.length === 0) return "–";
	return values.length === 1 ? values[0] : `${values[0]} +${values.length - 1}`;
}
