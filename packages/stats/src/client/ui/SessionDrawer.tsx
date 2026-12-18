import { GitBranch, GitFork } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { getUnifiedSessionDetail } from "../api";
import { formatMeasuredCompact, formatObservedCost, gatewayStatusTone } from "../data/gateway";
import {
	formatCompact,
	formatDurationMs,
	formatElapsed,
	formatErrorRate,
	formatEstimatedCost,
	formatInteger,
	formatRelativeTime,
	formatTimestamp,
} from "../data/formatters";
import { provenanceBreakdownTitle } from "../data/pricing";
import { useQuery } from "../data/query";
import { formatRoute } from "../data/routes";
import type { ListScope } from "../data/session-query";
import { healthTone, projectLabel, sessionAgentLabel, shortSessionId } from "../data/sessions";
import { buildHash, parseHash } from "../data/useHashRoute";
import { promptBreakdownTitle, requestStatus, sumPromptTokens, TOTAL_PROMPT_TITLE } from "../data/view-models";
import type {
	UnifiedSessionDetail,
	UnifiedSessionGatewayObservation,
	UnifiedSessionRequest,
	UnifiedSessionSummary,
	UnifiedSessionToolSummary,
	UnifiedSessionTreeNode,
} from "../types";
import { Badge, Dot, errorRateTone } from "./Badge";
import { Drawer, KeyValues } from "./Drawer";
import { Pager } from "./Pager";
import { ProvenanceBadge, RequestCost } from "./Pricing";
import { REQUEST_STATUS } from "./RequestDrawer";
import { SourceTag } from "./SourceTag";
import { Stat, StatGrid } from "./Stat";
import { EmptyState, ErrorState, Skeleton } from "./States";
import { type Column, LabelCell, Table } from "./Table";
import "./session-drawer.css";

/** Rows per request and gateway page inside the drawer. */
const DETAIL_PAGE_SIZE = 25;
/** Subagent tree rows shown before "Show all". */
const TREE_ROWS = 12;

export interface SessionDrawerProps {
	/** Unified session ID; `null` closes the drawer. */
	id: string | null;
	/** Global filters; the drawer spans the session's whole lifetime, so the range is not applied. */
	scope: ListScope;
	onClose: () => void;
	onOpenSession: (id: string) => void;
	onRequestClick: (id: number) => void;
}

/** One session: totals, identity, subagent tree, requests with cost provenance, tools, and linked gateway rows. */
export function SessionDrawer({ id, scope, onClose, onOpenSession, onRequestClick }: SessionDrawerProps) {
	const [requestPage, setRequestPage] = useState(1);
	const [gatewayPage, setGatewayPage] = useState(1);
	// Another session starts at its first pages.
	useEffect(() => {
		setRequestPage(1);
		setGatewayPage(1);
	}, [id]);
	const { sources, route } = scope;
	const query = useQuery(
		["session-detail", id, sources, route, requestPage, gatewayPage],
		({ signal }) =>
			getUnifiedSessionDetail(
				id ?? "",
				{ range: "all", sources, route, host: null },
				{ requestPage, gatewayPage, pageSize: DETAIL_PAGE_SIZE },
				signal,
			),
		{ enabled: id !== null },
	);
	// Never show another session's payload under this id; page turns of the same session keep it on screen.
	const detail = query.data !== null && query.data.session.id === id ? query.data : null;
	const session = detail?.session ?? null;
	const tracePath = session ? traceFile(session) : null;

	return (
		<Drawer
			open={id !== null}
			onClose={onClose}
			width={880}
			title={session ? (session.title ?? <span className="mono">{session.id}</span>) : "Session"}
			subtitle={
				session ? (
					<>
						<span className="mono">{session.host}</span> · {sessionAgentLabel(session)}
						{session.startedAt !== null && (
							<>
								{" "}
								·{" "}
								<span title={formatTimestamp(session.startedAt)}>{formatRelativeTime(session.startedAt)}</span>
							</>
						)}{" "}
						· <span className="mono">{shortSessionId(session.id)}</span>
					</>
				) : id !== null ? (
					<span className="mono">{id}</span>
				) : undefined
			}
			actions={
				tracePath ? (
					<a
						className="btn"
						data-size="sm"
						data-variant="ghost"
						href={buildHash({
							...parseHash(window.location.hash),
							section: "traces",
							session: tracePath,
							sessionId: null,
						})}
						onClick={onClose}
						title="Open this session's transcript in the trace view"
					>
						<GitBranch size={13} /> Trace
					</a>
				) : undefined
			}
		>
			{detail ? (
				<SessionDetailBody
					detail={detail}
					stale={query.stale || query.refreshing}
					requestPage={requestPage}
					gatewayPage={gatewayPage}
					onRequestPage={setRequestPage}
					onGatewayPage={setGatewayPage}
					onOpenSession={onOpenSession}
					onRequestClick={onRequestClick}
					filtered={sources !== null || route !== null}
				/>
			) : query.error ? (
				<ErrorState
					error={
						"status" in query.error && query.error.status === 404
							? "This session has no activity under the current source or route filter."
							: query.error
					}
					onRetry={query.refetch}
				/>
			) : (
				<div className="stack" style={{ gap: 12 }}>
					<Skeleton height={72} />
					<Skeleton height={120} />
					<Skeleton height={220} />
				</div>
			)}
		</Drawer>
	);
}

/** Local transcript path recorded for an omp transcript session, which the trace view can open. */
function traceFile(session: UnifiedSessionSummary): string | null {
	const file = session.metadata.file_path;
	return session.origins.includes("transcript") && typeof file === "string" && file.endsWith(".jsonl") ? file : null;
}

interface SessionDetailBodyProps {
	detail: UnifiedSessionDetail;
	stale: boolean;
	requestPage: number;
	gatewayPage: number;
	onRequestPage: (page: number) => void;
	onGatewayPage: (page: number) => void;
	onOpenSession: (id: string) => void;
	onRequestClick: (id: number) => void;
	filtered: boolean;
}

function SessionDetailBody({
	detail,
	stale,
	requestPage,
	gatewayPage,
	onRequestPage,
	onGatewayPage,
	onOpenSession,
	onRequestClick,
	filtered,
}: SessionDetailBodyProps) {
	const { session, requests, tools, gateway, subagentTree } = detail;
	const toolErrorRate = session.toolCalls > 0 ? session.toolErrors / session.toolCalls : 0;
	const outcome = typeof session.outcome === "string" && session.outcome !== "unknown" ? session.outcome : null;

	return (
		<>
			{filtered && (
				<p className="micro session-drawer-note">
					Totals, requests and tools follow the source and route filters, across the session's whole lifetime.
				</p>
			)}
			{/* A wrapper keeps the grid from shrinking inside the scrolling flex body. */}
			<div>
				<StatGrid min={130}>
					<Stat
						size="sm"
						label="Requests"
						value={formatInteger(session.requests)}
						hint={session.failedRequests > 0 ? `${formatInteger(session.failedRequests)} failed` : "none failed"}
					/>
					<Stat
						size="sm"
						label="Tokens"
						title="Uncached input + cache reads + cache writes + output"
						value={formatCompact(session.totalTokens)}
						hint={`${formatCompact(session.totalOutputTokens)} output`}
					/>
					<Stat
						size="sm"
						label="Total prompt"
						title={TOTAL_PROMPT_TITLE}
						value={formatCompact(sumPromptTokens(session))}
						hint={`${formatCompact(session.totalInputTokens)} uncached`}
					/>
					<Stat
						size="sm"
						label="Cost"
						title={`API-equivalent cost by pricing provenance:\n${provenanceBreakdownTitle(session)}`}
						value={formatEstimatedCost(session.totalCost, session.unpricedRequests)}
						hint={
							session.unpricedRequests > 0
								? `${formatCompact(session.unpricedRequests)} unpriced`
								: session.noUsageRequests > 0
									? `${formatCompact(session.noUsageRequests)} no-usage`
									: "all priced"
						}
					/>
					<Stat
						size="sm"
						label="Duration"
						value={session.duration === null ? "–" : formatElapsed(session.duration)}
						hint={
							session.lastActivityAt !== null ? `last ${formatRelativeTime(session.lastActivityAt)}` : undefined
						}
					/>
					<Stat
						size="sm"
						label="Tool calls"
						value={formatInteger(session.toolCalls)}
						hint={session.toolCalls > 0 ? `${formatErrorRate(toolErrorRate)} errors` : undefined}
					/>
				</StatGrid>
			</div>

			<section>
				<div className="section-label">Identity</div>
				<KeyValues
					items={[
						{ key: "source", label: "Source", value: <SourceTag source={session.source} /> },
						{ key: "origins", label: "Origins", value: session.origins.join(", ") },
						{ key: "host", label: "Host", value: session.host },
						{ key: "agent", label: "Agent", value: sessionAgentLabel(session) },
						{
							key: "project",
							label: "Project",
							value: <span title={session.project.id ?? undefined}>{projectLabel(session.project)}</span>,
						},
						...(session.project.cwd ? [{ key: "cwd", label: "Directory", value: session.project.cwd }] : []),
						...(session.project.gitRemote
							? [{ key: "remote", label: "Git remote", value: session.project.gitRemote }]
							: []),
						...(session.parentSessionId
							? [
									{
										key: "parent",
										label: "Parent session",
										value: (
											<button
												type="button"
												className="link-button mono"
												onClick={() => onOpenSession(session.parentSessionId ?? "")}
											>
												{shortSessionId(session.parentSessionId)}
											</button>
										),
									},
								]
							: []),
						{ key: "models", label: "Models", value: session.models.join(", ") || "–" },
						{ key: "providers", label: "Providers", value: session.providers.join(", ") || "–" },
						{ key: "routes", label: "Routes", value: session.routes.map(formatRoute).join(", ") || "–" },
						...(outcome !== null || session.health.grade !== null
							? [
									{
										key: "outcome",
										label: "Outcome",
										value: (
											<span className="row" style={{ gap: 6 }}>
												{session.health.grade !== null && (
													<Badge tone={healthTone(session.health.grade)} mono>
														{session.health.grade}
													</Badge>
												)}
												{outcome}
											</span>
										),
									},
								]
							: []),
						{ key: "id", label: "Session ID", value: session.id },
					]}
				/>
			</section>

			{(subagentTree.children.length > 0 || session.parentSessionId) && (
				<section>
					<div className="section-label">Subagents</div>
					<SubagentTree
						root={subagentTree}
						currentId={session.id}
						cycles={detail.cycleSessionIds}
						onOpenSession={onOpenSession}
					/>
				</section>
			)}

			<section>
				<div className="section-label">Tools · {formatInteger(tools.length)}</div>
				<ToolTable tools={tools} />
			</section>

			<section data-stale={stale}>
				<div className="section-label">Requests · {formatInteger(requests.total)}</div>
				<Table
					rows={requests.items}
					rowKey={row => row.id}
					columns={REQUEST_COLUMNS}
					onRowClick={row => onRequestClick(row.id)}
					dense
					empty={<EmptyState title="No requests in this session" />}
				/>
				{requests.total > DETAIL_PAGE_SIZE && (
					<div className="session-drawer-pager">
						<Pager
							page={requestPage}
							pageSize={DETAIL_PAGE_SIZE}
							total={requests.total}
							noun="requests"
							disabled={stale}
							onPage={onRequestPage}
						/>
					</div>
				)}
			</section>

			<section data-stale={stale}>
				<div className="section-label" title="Transport observations; never added to the session totals above">
					Gateway observations · {formatInteger(gateway.total)} · not additive
				</div>
				<Table
					rows={gateway.items}
					rowKey={row => row.id}
					columns={GATEWAY_COLUMNS}
					dense
					empty={<EmptyState title="No gateway rows linked to this session" />}
				/>
				{gateway.total > DETAIL_PAGE_SIZE && (
					<div className="session-drawer-pager">
						<Pager
							page={gatewayPage}
							pageSize={DETAIL_PAGE_SIZE}
							total={gateway.total}
							noun="observations"
							disabled={stale}
							onPage={onGatewayPage}
						/>
					</div>
				)}
			</section>
		</>
	);
}

/** Parent and descendants; the open session is highlighted, the others open on click. */
function SubagentTree({
	root,
	currentId,
	cycles,
	onOpenSession,
}: {
	root: UnifiedSessionTreeNode;
	currentId: string;
	cycles: readonly string[];
	onOpenSession: (id: string) => void;
}) {
	const rows = useMemo(() => {
		const flat: { node: UnifiedSessionTreeNode; depth: number }[] = [];
		const walk = (node: UnifiedSessionTreeNode, depth: number) => {
			flat.push({ node, depth });
			for (const child of node.children) walk(child, depth + 1);
		};
		walk(root, 0);
		return flat;
	}, [root]);
	const [expanded, setExpanded] = useState(false);
	const parentId = root.session.parentSessionId;
	// Keep the open session visible even when it sits past the collapsed cut.
	const currentIndex = rows.findIndex(row => row.node.session.id === currentId);
	const limit = expanded ? rows.length : Math.max(TREE_ROWS, currentIndex + 1);
	return (
		<div className="session-tree">
			{parentId && (
				<button type="button" className="session-tree-row" onClick={() => onOpenSession(parentId)}>
					<span className="session-tree-label dim">↑ Parent session</span>
					<span className="mono dim">{shortSessionId(parentId)}</span>
				</button>
			)}
			{rows.slice(0, limit).map(({ node, depth }) => {
				const { session } = node;
				const current = session.id === currentId;
				return (
					<button
						key={session.id}
						type="button"
						className="session-tree-row"
						data-current={current}
						style={{ paddingLeft: 10 + depth * 18 }}
						onClick={current ? undefined : () => onOpenSession(session.id)}
						aria-current={current ? "true" : undefined}
					>
						<span className="session-tree-label">
							{depth > 0 && <GitFork size={12} className="dim" />}
							<span className="truncate">{session.title ?? session.id}</span>
							<span className="cell-secondary">{sessionAgentLabel(session)}</span>
						</span>
						<span className="session-tree-stats" title={provenanceBreakdownTitle(session)}>
							<span className="num dim">{formatInteger(session.requests)} req</span>
							<span className="num">{formatEstimatedCost(session.totalCost, session.unpricedRequests)}</span>
							{session.unpricedRequests > 0 && (
								<span className="usage-cost-marker" data-tone="warn">
									+{formatCompact(session.unpricedRequests)} unpriced
								</span>
							)}
						</span>
					</button>
				);
			})}
			{rows.length > limit && (
				<button type="button" className="session-tree-row session-tree-more" onClick={() => setExpanded(true)}>
					Show all {formatInteger(rows.length)} sessions
				</button>
			)}
			{cycles.length > 0 && (
				<p className="micro">
					{formatInteger(cycles.length)} session{cycles.length === 1 ? "" : "s"} omitted: their parent links form a
					cycle.
				</p>
			)}
		</div>
	);
}

const REQUEST_COLUMNS: readonly Column<UnifiedSessionRequest>[] = [
	{
		key: "time",
		header: "When",
		render: row => (
			<span className="muted" title={formatTimestamp(row.timestamp)}>
				{formatTimestamp(row.timestamp)}
			</span>
		),
	},
	{
		key: "model",
		header: "Model",
		render: row => (
			<LabelCell
				primary={<span className="mono">{row.model}</span>}
				secondary={row.modelSelector && row.modelSelector !== row.model ? row.modelSelector : undefined}
			/>
		),
	},
	{
		key: "provider",
		header: "Provider",
		render: row => <span className="muted">{row.provider}</span>,
	},
	{
		key: "route",
		header: "Route",
		render: row => <span className="mono muted">{formatRoute(row.route)}</span>,
	},
	{
		key: "tokens",
		header: "Tokens",
		title: "Uncached input + cache reads + cache writes + output, with the total prompt under it",
		align: "right",
		render: row => (
			<span className="stack" style={{ gap: 0, alignItems: "flex-end" }}>
				<span
					className="num"
					title={`${promptBreakdownTitle(row)} · output ${formatInteger(row.totalOutputTokens)}${row.tokensKnown ? "" : "\nIncomplete counters: some components were not measured"}`}
				>
					{formatCompact(row.totalTokens)}
					{!row.tokensKnown && <span className="tone-warn">*</span>}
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
		align: "right",
		render: row => (
			<span className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
				<RequestCost cost={row.totalCost} provenance={row.costProvenance} reason={row.pricingReason} />
				<ProvenanceBadge provenance={row.costProvenance} reason={row.pricingReason} />
			</span>
		),
	},
	{
		key: "status",
		header: "Status",
		render: row => {
			const status = REQUEST_STATUS[requestStatus({ stopReason: row.stopReason, errorMessage: null })];
			return (
				<span className="row" style={{ gap: 6 }} title={row.stopReason}>
					<Dot tone={status.tone} />
					{status.label}
				</span>
			);
		},
	},
];

interface ToolRow extends UnifiedSessionToolSummary {
	errorRate: number;
}

function ToolTable({ tools }: { tools: readonly UnifiedSessionToolSummary[] }) {
	const rows = useMemo<ToolRow[]>(
		() => tools.map(tool => ({ ...tool, errorRate: tool.calls > 0 ? tool.errors / tool.calls : 0 })),
		[tools],
	);
	return (
		<Table
			rows={rows}
			rowKey={row => row.tool}
			columns={TOOL_COLUMNS}
			initialSort={{ key: "calls", dir: "desc" }}
			dense
			empty={<EmptyState title="No tool calls in this session" />}
		/>
	);
}

const TOOL_COLUMNS: readonly Column<ToolRow>[] = [
	{
		key: "tool",
		header: "Tool",
		sort: row => row.tool,
		render: row => <span className="mono">{row.tool}</span>,
	},
	{
		key: "calls",
		header: "Calls",
		align: "right",
		sort: row => row.calls,
		render: row => <span className="num">{formatInteger(row.calls)}</span>,
	},
	{
		key: "errors",
		header: "Errors",
		align: "right",
		sort: row => row.errorRate,
		render: row => (
			<span className="row" style={{ gap: 8, justifyContent: "flex-end" }}>
				<span className="num dim">{formatInteger(row.errors)}</span>
				<Badge tone={row.errors > 0 ? errorRateTone(row.errorRate) : "neutral"} mono>
					{formatErrorRate(row.errorRate)}
				</Badge>
			</span>
		),
	},
	{
		key: "pending",
		header: "No result",
		title: "Calls without an observed result (not counted as successes)",
		align: "right",
		sort: row => row.pending ?? 0,
		render: row => <span className="num dim">{row.pending ? formatInteger(row.pending) : "–"}</span>,
	},
	{
		key: "avg",
		header: "Avg duration",
		align: "right",
		sort: row => (row.duration !== null && row.calls > 0 ? row.duration / row.calls : -1),
		render: row => (
			<span className="num">
				{row.duration !== null && row.calls > 0 ? formatDurationMs(row.duration / row.calls) : "–"}
			</span>
		),
	},
];

const ACCOUNTING_LABELS: Record<string, string> = {
	linked: "Linked",
	retry: "Retry",
	gateway: "Gateway source",
	pending: "Pending",
	unjournaled: "Excluded",
};

const GATEWAY_COLUMNS: readonly Column<UnifiedSessionGatewayObservation>[] = [
	{
		key: "time",
		header: "When",
		render: row => <span className="muted">{formatTimestamp(row.timestamp)}</span>,
	},
	{
		key: "model",
		header: "Model",
		render: row => (
			<LabelCell
				primary={<span className="mono">{row.model ?? "unknown"}</span>}
				secondary={row.provider ?? "unknown provider"}
			/>
		),
	},
	{
		key: "route",
		header: "Route",
		render: row => <span className="mono muted">{formatRoute(row.route)}</span>,
	},
	{
		key: "status",
		header: "Status",
		render: row => (
			<span title={row.stopReason ?? undefined}>
				<Badge tone={gatewayStatusTone(row.status)}>{row.status ?? "unknown"}</Badge>
			</span>
		),
	},
	{
		key: "accounting",
		header: "Accounting",
		title: "How the observation relates to canonical usage",
		render: row => (
			<span className="stack" style={{ gap: 0 }}>
				<span>{ACCOUNTING_LABELS[row.accountingStatus] ?? row.accountingStatus}</span>
				<span className="cell-secondary">{row.requestClass}</span>
			</span>
		),
	},
	{
		key: "tokens",
		header: "Tokens",
		align: "right",
		render: row => <span className="num">{formatMeasuredCompact(row.totalTokens)}</span>,
	},
	{
		key: "cost",
		header: "Observed",
		title: "Charge the gateway observed; N/A when it reported none",
		align: "right",
		render: row => <span className="num">{formatObservedCost(row.cost)}</span>,
	},
	{
		key: "latency",
		header: "Latency",
		align: "right",
		render: row => <span className="num">{formatDurationMs(row.latency)}</span>,
	},
];
