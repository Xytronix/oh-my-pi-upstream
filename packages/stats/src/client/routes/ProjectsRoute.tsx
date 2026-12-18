import { useMemo } from "react";
import { getUnifiedProjects } from "../api";
import { formatAgo, formatCompact, formatInteger, formatTimestamp } from "../data/formatters";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import { formatRoute } from "../data/routes";
import { effectiveSort, type ListQuery, type ListScope, PROJECT_PAGE_SIZE } from "../data/session-query";
import { projectLabel } from "../data/sessions";
import { describeSources } from "../data/sources";
import type { UnifiedProjectSummary } from "../types";
import {
	Badge,
	Card,
	type Column,
	EmptyState,
	PageHeader,
	Pager,
	QueryView,
	Table,
	TableSkeleton,
	UsageCost,
} from "../ui";
import "./sessions.css";

export interface ProjectsRouteProps {
	active: boolean;
	scope: ListScope;
	list: ListQuery;
	onListChange: (list: ListQuery) => void;
	/** Hash of the Sessions page filtered to one project (`unknown` for sessions without one). */
	sessionsHref: (projectId: string) => string;
}

/** Models listed per project row. */
const TOP_MODELS_SHOWN = 2;

export function ProjectsRoute({ active, scope, list, onListChange, sessionsHref }: ProjectsRouteProps) {
	const { range, sources, route, host } = scope;
	const projects = useQuery(
		["unified-projects", range, sources, route, host, list],
		({ signal }) => getUnifiedProjects({ range, sources, route, host }, list, signal),
		{ enabled: active },
	);
	const meta = rangeMeta(range);
	const sort = effectiveSort("projects", list);
	const columns = useMemo(() => projectColumns(sessionsHref), [sessionsHref]);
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
				title="Projects"
				description={`Canonical projects with sessions ${scopeLabel ? `${scopeLabel} ` : ""}in ${meta.windowLabel}. A git remote joins checkouts across hosts and worktrees; path-only projects stay on their host. Open a project for its sessions.`}
			/>

			<Card
				index={1}
				title="Projects"
				description={
					projects.data
						? `${formatInteger(projects.data.total)} project${projects.data.total === 1 ? "" : "s"}, sorted on the server`
						: "Loading projects…"
				}
				flush
				stale={projects.stale}
				footer={
					projects.data && projects.data.total > 0 ? (
						<Pager
							page={list.page}
							pageSize={PROJECT_PAGE_SIZE}
							total={projects.data.total}
							noun="projects"
							disabled={projects.stale}
							onPage={page => onListChange({ ...list, page })}
						/>
					) : undefined
				}
			>
				<QueryView query={projects} skeleton={<TableSkeleton rows={12} />}>
					{data => (
						<Table
							rows={data.items}
							rowKey={row => row.project.id ?? "unknown"}
							columns={columns}
							sortState={{ key: sort.sort, dir: sort.order }}
							onSortChange={next => onListChange({ ...list, sort: next.key, order: next.dir, page: 1 })}
							onRowClick={row => {
								window.location.hash = sessionsHref(row.project.id ?? "unknown");
							}}
							dense
							empty={
								<EmptyState
									title={`No projects in ${meta.windowLabel}`}
									hint="Clear a filter or pick a wider range."
								/>
							}
						/>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

/** Secondary line of a project: its remote, else its single checkout, else its identity. */
function projectDetail(row: UnifiedProjectSummary): string {
	const remote = row.project.gitRemote?.replace(/^(?:https?:\/\/|ssh:\/\/|git@)/u, "").replace(/\.git$/u, "");
	if (remote) return remote;
	if (row.project.cwd) return row.project.cwd;
	if (row.cwds.length > 1) return `${formatInteger(row.cwds.length)} checkouts`;
	return row.project.id ?? "no project identity";
}

function projectColumns(sessionsHref: (projectId: string) => string): Column<UnifiedProjectSummary>[] {
	return [
		{
			key: "name",
			header: "Project",
			sortable: true,
			render: row => (
				<span className="stack" style={{ gap: 0 }}>
					<a
						className="cell-primary truncate projects-name projects-link"
						href={sessionsHref(row.project.id ?? "unknown")}
						onClick={e => e.stopPropagation()}
						title={`Sessions of this project\n${row.project.id ?? "Unknown project"}`}
					>
						{row.project.id === null ? <span className="dim">Unknown project</span> : projectLabel(row.project)}
					</a>
					<span
						className="cell-secondary mono truncate projects-name"
						title={[...row.cwds, ...row.gitRoots].join("\n") || undefined}
					>
						{projectDetail(row)}
					</span>
				</span>
			),
		},
		{
			key: "hosts",
			header: "Hosts",
			render: row => (
				<span className="projects-hosts">
					{row.hosts.map(value => (
						<Badge key={value} mono>
							{value}
						</Badge>
					))}
				</span>
			),
		},
		{
			key: "sessions",
			header: "Sessions",
			sortable: true,
			align: "right",
			render: row => (
				<span
					className="stack"
					style={{ gap: 0, alignItems: "flex-end" }}
					title={`${formatInteger(row.rootSessions)} root · ${formatInteger(row.subagentSessions)} subagent`}
				>
					<span className="num">{formatInteger(row.sessions)}</span>
					{row.subagentSessions > 0 && (
						<span className="cell-secondary num">{formatInteger(row.subagentSessions)} subagent</span>
					)}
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
						<span className="cell-secondary num">{formatCompact(row.failedRequests)} failed</span>
					)}
				</span>
			),
		},
		{
			key: "tokens",
			header: "Tokens",
			sortable: true,
			align: "right",
			title: "Uncached input + cache reads + cache writes + output",
			render: row => (
				<span className="num" title={formatInteger(row.totalTokens)}>
					{formatCompact(row.totalTokens)}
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
			header: "Top models",
			title: "Busiest models by requests",
			render: row =>
				row.topModels.length === 0 ? (
					<span className="dim">–</span>
				) : (
					<span className="projects-models" title={row.models.join("\n")}>
						{row.topModels.slice(0, TOP_MODELS_SHOWN).map(model => (
							<span key={model.model} className="projects-model">
								<span className="mono truncate">{model.model}</span>
								<span className="num dim">{formatCompact(model.requests)}</span>
							</span>
						))}
						{row.models.length > TOP_MODELS_SHOWN && (
							<span className="cell-secondary">+{formatInteger(row.models.length - TOP_MODELS_SHOWN)} more</span>
						)}
					</span>
				),
		},
		{
			key: "toolErrors",
			header: "Tool errors",
			sortable: true,
			align: "right",
			render: row =>
				row.toolCalls === 0 ? (
					<span className="dim">–</span>
				) : (
					<span
						className="num"
						title={`${formatInteger(row.toolErrors)} of ${formatInteger(row.toolCalls)} tool calls failed`}
					>
						<span className={row.toolErrors > 0 ? "tone-bad" : "dim"}>{formatCompact(row.toolErrors)}</span>
						<span className="dim"> / {formatCompact(row.toolCalls)}</span>
					</span>
				),
		},
		{
			key: "endedAt",
			header: "Last active",
			sortable: true,
			align: "right",
			render: row =>
				row.endedAt === null ? (
					<span className="dim">–</span>
				) : (
					<span className="muted" title={formatTimestamp(row.endedAt)}>
						{formatAgo(row.endedAt)}
					</span>
				),
		},
	];
}
