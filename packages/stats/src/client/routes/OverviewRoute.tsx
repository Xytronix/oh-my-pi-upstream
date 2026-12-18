import { ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import { getOverviewStats, getRecentRequests, getSourceStats } from "../api";
import { Legend, ShareBar, TimeChart } from "../charts";
import { OTHER_COLOR } from "../data/colors";
import {
	formatAiCredits,
	formatCompact,
	formatDurationMs,
	formatErrorRate,
	formatEstimatedCost,
	formatInteger,
	formatMessageCost,
	formatPercent,
	formatRelativeTime,
	formatTimestamp,
	formatTokensPerSecond,
} from "../data/formatters";
import { excludedGatewayNote } from "../data/gateway";
import { type QueryResult, useQuery } from "../data/query";
import { bucketAxis, rangeMeta } from "../data/range";
import { formatRoute, type RouteSelection } from "../data/routes";
import { densify } from "../data/series";
import { describeSources, SOURCE_META, type SourceSelection } from "../data/sources";
import { sectionHash } from "../data/useHashRoute";
import {
	buildDecisionModelShare,
	buildUsageTokenShare,
	requestStatus,
	sumConversationTokens,
	sumPromptTokens,
	TOTAL_PROMPT_TITLE,
	type TokenShareSegment,
	type TokenShareView,
} from "../data/view-models";
import type { AgentType, MessageStats, SourcesStats, StatsSourceTotals, TimeRange } from "../types";
import {
	Badge,
	Card,
	ChartSkeleton,
	type Column,
	Dot,
	LabelCell,
	MeterCell,
	PageHeader,
	QueryView,
	Segmented,
	SourceTag,
	Stat,
	StatGrid,
	Table,
	TableSkeleton,
} from "../ui";
import { REQUEST_STATUS } from "../ui/RequestDrawer";

export interface OverviewRouteProps {
	active: boolean;
	range: TimeRange;
	sources: SourceSelection;
	route: RouteSelection;
	onRequestClick: (id: number) => void;
}

type ActivityMetric = "requests" | "tokens" | "cost";

const ACTIVITY_OPTIONS = [
	{ value: "requests" as const, label: "Requests" },
	{ value: "tokens" as const, label: "Tokens" },
	{ value: "cost" as const, label: "Cost" },
];

const AGENT_LABEL: Record<AgentType, string> = { main: "Main agent", subagent: "Subagents", advisor: "Advisor" };
const AGENT_COLOR: Record<AgentType, string> = {
	main: "var(--chart-primary)",
	subagent: "var(--chart-secondary)",
	advisor: "#9d7bff",
};

const TOKEN_MIX = [
	{ key: "input", label: "Uncached input", color: "#5b8cff" },
	{ key: "cacheRead", label: "Cache read", color: "var(--chart-primary)" },
	{ key: "cacheWrite", label: "Cache write", color: "#f5b54a" },
	{ key: "output", label: "Output", color: "var(--chart-secondary)" },
] as const;

export function OverviewRoute({ active, range, sources, route, onRequestClick }: OverviewRouteProps) {
	const overview = useQuery(
		["overview", range, sources, route],
		({ signal }) => getOverviewStats(range, sources, route, signal),
		{ enabled: active },
	);
	const sourceTotals = useQuery(
		["sources", range, sources, route],
		({ signal }) => getSourceStats(range, sources, route, signal),
		{ enabled: active },
	);
	const recent = useQuery(
		["recent-requests", sources, route],
		({ signal }) => getRecentRequests(12, sources, route, signal),
		{ enabled: active },
	);
	const [metric, setMetric] = useState<ActivityMetric>("requests");
	const meta = rangeMeta(range);
	const via = route === null ? "" : ` via ${formatRoute(route)}`;

	const series = useMemo(() => {
		const points = overview.data?.timeSeries ?? [];
		const buckets = bucketAxis(
			range,
			points.map(p => p.timestamp),
		);
		return {
			buckets,
			requests: densify(points, buckets, p => p.requests - p.errors),
			errors: densify(points, buckets, p => p.errors),
			tokens: densify(points, buckets, p => p.tokens),
			cost: densify(points, buckets, p => p.cost),
			all: densify(points, buckets, p => p.requests),
		};
	}, [overview.data, range]);

	const attribution = useMemo(() => {
		const data = overview.data;
		if (!data) return null;
		return {
			usage: buildUsageTokenShare(data.byAgentType, data.bySideChannel),
			decisions: buildDecisionModelShare(data.bySideChannel),
		};
	}, [overview.data]);

	const chartSeries =
		metric === "requests"
			? [
					{ key: "ok", label: "Succeeded", color: "var(--chart-primary)", values: series.requests },
					{ key: "err", label: "Failed", color: "var(--bad)", values: series.errors },
				]
			: metric === "tokens"
				? [{ key: "tokens", label: "Tokens", color: "var(--chart-primary)", values: series.tokens }]
				: [{ key: "cost", label: "API-equivalent", color: "var(--chart-secondary)", values: series.cost }];

	return (
		<div className="page">
			<PageHeader
				title="Overview"
				description={
					sources === null
						? `Usage across every source${via} in ${meta.windowLabel}, each request counted once.`
						: `Usage from ${describeSources(sources)}${via} in ${meta.windowLabel}.`
				}
			/>

			<QueryView query={overview} skeleton={<ChartSkeleton height={112} />}>
				{({ overall }) => (
					<div data-stale={overview.stale} className="stack" style={{ gap: 16 }}>
						<StatGrid min={190}>
							<Stat
								label="API-equivalent cost"
								title="What this usage would cost at public API rates"
								value={formatEstimatedCost(overall.totalCost, overall.unpricedRequests)}
								hint={
									overall.unpricedRequests > 0
										? `${formatInteger(overall.unpricedRequests)} unpriced`
										: undefined
								}
								spark={series.cost}
								sparkColor="var(--chart-secondary)"
							/>
							<Stat
								label="Requests"
								value={formatInteger(overall.totalRequests)}
								hint={`${formatInteger(overall.failedRequests)} failed`}
								spark={series.all}
							/>
							<Stat
								label="Conversation tokens"
								title="Uncached input + cache reads + cache writes + output"
								value={formatCompact(sumConversationTokens(overall))}
								hint={`${formatCompact(overall.totalOutputTokens)} output`}
								spark={series.tokens}
							/>
							<Stat
								label="Total prompt"
								title={TOTAL_PROMPT_TITLE}
								value={formatCompact(sumPromptTokens(overall))}
								hint="uncached + cache read + write"
							/>
							<Stat
								label="Cache rate"
								title="Cache reads ÷ (uncached input + cache reads)"
								value={formatPercent(overall.cacheRate)}
								hint={`${formatPercent(overall.cacheSavings)} saved`}
							/>
							<Stat
								label="Error rate"
								value={formatErrorRate(overall.errorRate)}
								hint={`${formatInteger(overall.successfulRequests)} succeeded`}
								spark={series.errors}
								sparkColor="var(--bad)"
							/>
						</StatGrid>
						<StatGrid min={140}>
							<Stat size="sm" label="Uncached input" value={formatCompact(overall.totalInputTokens)} />
							<Stat size="sm" label="Cache read" value={formatCompact(overall.totalCacheReadTokens)} />
							<Stat size="sm" label="Cache write" value={formatCompact(overall.totalCacheWriteTokens)} />
							<Stat size="sm" label="Output" value={formatCompact(overall.totalOutputTokens)} />
							<Stat
								size="sm"
								label="Premium requests"
								value={formatInteger(Math.round(overall.totalPremiumRequests * 100) / 100)}
							/>
							<Stat size="sm" label="AI credits" value={formatAiCredits(overall.totalAiuNano)} />
							<Stat size="sm" label="Tokens/s" value={formatTokensPerSecond(overall.avgTokensPerSecond)} />
							<Stat size="sm" label="Avg latency" value={formatDurationMs(overall.avgDuration)} />
							<Stat size="sm" label="Avg TTFT" value={formatDurationMs(overall.avgTtft)} />
						</StatGrid>
					</div>
				)}
			</QueryView>

			<SourcesCard query={sourceTotals} />

			<div className="grid grid-main-side">
				<Card
					index={1}
					title="Activity"
					description={`Per ${meta.bucketMs < 3_600_000 ? "5 minutes" : meta.bucketMs < 86_400_000 ? "hour" : "day"}`}
					actions={<Segmented size="sm" options={ACTIVITY_OPTIONS} value={metric} onChange={setMetric} />}
					stale={overview.stale}
				>
					<QueryView query={overview} skeleton={<ChartSkeleton height={260} />}>
						{() => (
							<TimeChart
								buckets={series.buckets}
								bucketMs={meta.bucketMs}
								series={chartSeries}
								height={260}
								format={metric === "cost" ? v => formatEstimatedCost(v, 0) : formatCompact}
							/>
						)}
					</QueryView>
				</Card>

				<Card index={2} title="Token mix" description="Where conversation tokens went" stale={overview.stale}>
					<QueryView query={overview} skeleton={<ChartSkeleton height={260} />}>
						{({ overall }) => {
							const mix = {
								input: overall.totalInputTokens,
								cacheRead: overall.totalCacheReadTokens,
								cacheWrite: overall.totalCacheWriteTokens,
								output: overall.totalOutputTokens,
							};
							const total = sumConversationTokens(overall);
							return (
								<div className="stack" style={{ gap: 18 }}>
									<div className="stack" style={{ gap: 10 }}>
										<ShareBar
											segments={TOKEN_MIX.map(t => ({
												key: t.key,
												label: t.label,
												value: mix[t.key],
												color: t.color,
											}))}
										/>
										<Legend
											items={TOKEN_MIX.map(t => ({
												key: t.key,
												label: t.label,
												color: t.color,
												value: total > 0 ? formatPercent(mix[t.key] / total, 0) : "–",
											}))}
										/>
									</div>
									{attribution && (
										<div className="stack" style={{ gap: 10 }}>
											<div className="section-label" style={{ marginBottom: 0 }}>
												By source
											</div>
											<ShareBreakdown view={attribution.usage} />
										</div>
									)}
								</div>
							);
						}}
					</QueryView>
				</Card>
			</div>

			{attribution && attribution.decisions.segments.length > 0 && (
				<Card
					index={3}
					title="Decision models"
					description="Where decision-model tokens went, by use case"
					stale={overview.stale}
				>
					<ShareBreakdown view={attribution.decisions} wide />
				</Card>
			)}

			<Card
				index={4}
				title={
					<>
						<Dot tone="live" pulse /> Latest requests
					</>
				}
				description="Most recent model calls across every session"
				actions={
					<a className="btn" data-size="sm" data-variant="ghost" href={sectionHash("requests")}>
						All requests <ArrowRight size={13} />
					</a>
				}
				flush
			>
				<QueryView query={recent} skeleton={<TableSkeleton rows={8} />}>
					{rows => (
						<Table
							rows={rows}
							rowKey={row => row.id ?? `${row.sessionFile}:${row.entryId}`}
							onRowClick={row => row.id !== undefined && onRequestClick(row.id)}
							columns={REQUEST_COLUMNS}
							dense
						/>
					)}
				</QueryView>
			</Card>
		</div>
	);
}

interface SourcesCardProps {
	query: QueryResult<SourcesStats>;
}

/**
 * Canonical totals per source. The rows partition the dashboard totals; the
 * gateway's excluded journaled-client traffic is reported beside them, never
 * added in.
 */
function SourcesCard({ query }: SourcesCardProps) {
	const excluded = query.data?.unjournaledGateway ?? null;
	const columns = useMemo<Column<StatsSourceTotals>[]>(() => {
		const rows = query.data?.sources ?? [];
		let total = 0;
		let max = 0;
		for (const row of rows) {
			total += row.totalRequests;
			max = Math.max(max, row.totalRequests);
		}
		return [
			{
				key: "source",
				header: "Source",
				render: row => (
					<LabelCell primary={<SourceTag source={row.source} />} secondary={SOURCE_META[row.source].description} />
				),
			},
			{
				key: "requests",
				header: "Requests",
				align: "right",
				width: 170,
				render: row => (
					<MeterCell
						value={row.totalRequests}
						max={max}
						display={formatInteger(row.totalRequests)}
						color={SOURCE_META[row.source].color}
					/>
				),
			},
			{
				key: "share",
				header: "Share",
				align: "right",
				render: row => (
					<span className="num muted">{total > 0 ? formatPercent(row.totalRequests / total) : "–"}</span>
				),
			},
			{
				key: "tokens",
				header: "Tokens",
				title: "Uncached input + cache reads + cache writes + output",
				align: "right",
				render: row => (
					<span
						className="num"
						title={
							row.unknownTokenRequests > 0
								? `${formatInteger(row.unknownTokenRequests)} requests without complete token counts`
								: undefined
						}
					>
						{formatCompact(row.totalTokens)}
					</span>
				),
			},
			{
				key: "cost",
				header: "Cost",
				title: "Recorded or API-equivalent cost; N/A when every request is unpriced",
				align: "right",
				render: row => <span className="num">{formatEstimatedCost(row.totalCost, row.unpricedRequests)}</span>,
			},
			{
				key: "pricing",
				header: "Priced",
				title: "Requests with a known cost vs. unpriced requests whose $0 is unknown spend, not free",
				align: "right",
				render: row => (
					<span
						className="num"
						title={`${formatInteger(row.pricedRequests)} priced (${formatInteger(row.freeRequests)} catalog-free) · ${formatInteger(row.unpricedRequests)} unpriced`}
					>
						{formatInteger(row.pricedRequests)}
						{row.unpricedRequests > 0 ? (
							<span className="tone-warn"> · {formatInteger(row.unpricedRequests)} unpriced</span>
						) : null}
					</span>
				),
			},
			{
				key: "ingested",
				header: "Last ingest",
				align: "right",
				render: row =>
					row.lastIngestedAt === null ? (
						<span className="dim">Never</span>
					) : (
						<span className="muted" title={formatTimestamp(row.lastIngestedAt)}>
							{formatRelativeTime(row.lastIngestedAt)}
						</span>
					),
			},
		];
	}, [query.data]);

	return (
		<Card
			index={1}
			title="Sources"
			description="Each request is counted once, under the source that journaled it, so the rows add up to the totals above."
			flush
			stale={query.stale}
			footer={
				excluded !== null && excluded.totalRequests > 0 ? (
					<>
						<span>{excludedGatewayNote(excluded.totalRequests, excluded.totalCost)}</span>
						<a className="btn" data-size="sm" data-variant="ghost" href={sectionHash("gateway")}>
							Gateway view <ArrowRight size={13} />
						</a>
					</>
				) : undefined
			}
		>
			<QueryView query={query} skeleton={<TableSkeleton rows={3} />}>
				{data => <Table rows={data.sources} rowKey={row => row.source} columns={columns} dense />}
			</QueryView>
		</Card>
	);
}

function segmentLabel(segment: TokenShareSegment): string {
	if (segment.kind === "agent") return AGENT_LABEL[segment.agentType];
	return segment.category.charAt(0).toUpperCase() + segment.category.slice(1);
}

function segmentColor(segment: TokenShareSegment, colors: ReadonlyMap<string, string>): string {
	if (segment.kind === "agent") return AGENT_COLOR[segment.agentType];
	return colors.get(segment.category) ?? OTHER_COLOR;
}

/**
 * A share bar over one row per segment: swatch, label, requests, tokens, percent of the bar.
 * `wide` lays the rows out in columns, for a card that spans the page.
 */
function ShareBreakdown({ view, wide = false }: { view: TokenShareView; wide?: boolean }) {
	const { segments, categoryColors } = view;
	return (
		<div className="stack" style={{ gap: 10 }}>
			<ShareBar
				segments={segments.map(s => ({
					key: s.key,
					label: segmentLabel(s),
					value: s.tokens,
					color: segmentColor(s, categoryColors),
				}))}
			/>
			<div className={wide ? "grid grid-3" : "stack"} style={{ gap: wide ? "10px 28px" : 10 }}>
				{segments.map(s => (
					<div key={s.key} className="row" style={{ justifyContent: "space-between" }}>
						<span className="row" style={{ minWidth: 0 }}>
							<span className="swatch" style={{ background: segmentColor(s, categoryColors) }} />
							<span className="truncate">{segmentLabel(s)}</span>
							<span className="dim num" style={{ flexShrink: 0 }}>
								{formatInteger(s.requests)} req
							</span>
						</span>
						<span className="row" style={{ flexShrink: 0 }}>
							<span className="dim num">{formatCompact(s.tokens)}</span>
							<span className="num" style={{ minWidth: 48, textAlign: "right" }}>
								{formatPercent(s.share)}
							</span>
						</span>
					</div>
				))}
			</div>
		</div>
	);
}

const REQUEST_COLUMNS = [
	{
		key: "model",
		header: "Model",
		render: (row: MessageStats) => <LabelCell primary={row.model} secondary={row.provider} />,
	},
	{
		key: "source",
		header: "Source",
		render: (row: MessageStats) => <SourceTag source={row.source ?? "omp"} />,
	},
	{
		key: "route",
		header: "Route",
		render: (row: MessageStats) => <span className="mono muted">{formatRoute(row.route)}</span>,
	},
	{
		key: "time",
		header: "When",
		render: (row: MessageStats) => <span className="muted">{formatRelativeTime(row.timestamp)}</span>,
	},
	{
		key: "tokens",
		header: "Tokens",
		align: "right" as const,
		render: (row: MessageStats) => <span className="num">{formatInteger(row.usage.totalTokens)}</span>,
	},
	{
		key: "cost",
		header: "Cost",
		align: "right" as const,
		render: (row: MessageStats) => <span className="num">{formatMessageCost(row, 4)}</span>,
	},
	{
		key: "duration",
		header: "Duration",
		align: "right" as const,
		render: (row: MessageStats) => <span className="num">{formatDurationMs(row.duration)}</span>,
	},
	{
		key: "status",
		header: "Status",
		align: "right" as const,
		render: (row: MessageStats) => {
			const status = REQUEST_STATUS[requestStatus(row)];
			return <Badge tone={status.tone}>{status.label}</Badge>;
		},
	},
];
