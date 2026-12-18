import "./costs.css";
import { useMemo, useState } from "react";
import { getCostDashboardStats, getUnpricedModels } from "../api";
import { Chart, type ChartSeries, Legend, ShareBar, useHiddenSeries } from "../charts";
import { buildModelColorLookup, modelKey, OTHER_COLOR, SERIES_COLORS } from "../data/colors";
import {
	formatCompact,
	formatCost,
	formatEstimatedCost,
	formatInteger,
	formatPercent,
	formatRelativeTime,
	formatTimestamp,
} from "../data/formatters";
import { PROVENANCES, provenanceTitle, summarizeUnpricedReasons } from "../data/pricing";
import { useQuery } from "../data/query";
import { bucketAxis, rangeMeta } from "../data/range";
import { formatRoute, type RouteSelection } from "../data/routes";
import { densify, pivotSeries } from "../data/series";
import type { SourceSelection } from "../data/sources";
import { buildCostSummary, type CostComponents, type CostModelRow, type CostSummaryView } from "../data/view-models";
import type { CostDashboardStats, TimeRange, UnpricedModelStats } from "../types";
import {
	Card,
	ChartSkeleton,
	type Column,
	EmptyState,
	LabelCell,
	MeterCell,
	PageHeader,
	ProvenanceBadge,
	QueryView,
	Segmented,
	Skeleton,
	Stat,
	StatGrid,
	Swatch,
	Table,
	TableSkeleton,
} from "../ui";

export interface CostsRouteProps {
	active: boolean;
	range: TimeRange;
	sources: SourceSelection;
	route: RouteSelection;
}

type SplitMode = "model" | "component";

const SPLIT_OPTIONS = [
	{ value: "model" as const, label: "By model" },
	{ value: "component" as const, label: "By component" },
];

/** Models stacked individually in the daily chart; the rest fold into "Other". */
const MODEL_LIMIT = 6;

/** The cost series is bucketed by local calendar day on the server. */
const DAY_MS = 86_400_000;

const COMPONENTS = [
	{ key: "costInput", label: "Uncached input", color: "#5b8cff" },
	{ key: "costOutput", label: "Output", color: "var(--chart-secondary)" },
	{ key: "costCacheRead", label: "Cache read", color: "var(--chart-primary)" },
	{ key: "costCacheWrite", label: "Cache write", color: "#f5b54a" },
] as const satisfies readonly { key: keyof CostComponents; label: string; color: string }[];

const LOCAL_DAY = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const LOCAL_DAY_LONG = new Intl.DateTimeFormat(undefined, {
	weekday: "short",
	month: "short",
	day: "numeric",
	year: "numeric",
});

export function CostsRoute({ active, range, sources, route }: CostsRouteProps) {
	const query = useQuery(
		["costs", range, sources, route],
		({ signal }) => getCostDashboardStats(range, sources, route, signal),
		{ enabled: active },
	);
	const unpriced = useQuery(
		["unpriced-models", range, sources, route],
		({ signal }) => getUnpricedModels(range, sources, route, signal),
		{ enabled: active },
	);
	const meta = rangeMeta(range);
	const [split, setSplit] = useState<SplitMode>("model");
	const [hidden, toggleSeries] = useHiddenSeries();
	const view = useMemo(() => (query.data ? buildCostsView(query.data, range) : null), [query.data, range]);
	// Stable columns: a fresh array would make Table re-sort on every render.
	const columns = useMemo(() => (view ? buildCostColumns(view) : []), [view]);
	const isEmpty = (data: CostDashboardStats) => data.costSeries.length === 0;
	const empty = <EmptyState title="No usage in this range" hint="Pick a wider range in the top bar." />;

	return (
		<div className="page">
			<PageHeader
				title="Costs"
				description={`What ${meta.windowLabel} of usage${route === null ? "" : ` via ${formatRoute(route)}`} would cost at public API rates. Usage without a recorded or catalog price is counted as unpriced, not free.`}
			/>

			<QueryView
				query={query}
				skeleton={<Skeleton height={112} style={{ borderRadius: 12 }} />}
				isEmpty={isEmpty}
				empty={empty}
			>
				{() => view && <CostStats view={view} stale={query.stale} />}
			</QueryView>

			<div className="grid grid-main-side">
				<Card
					index={1}
					title="Daily estimate"
					description={split === "model" ? "Per day, stacked by model" : "Per day, stacked by billing component"}
					actions={
						<Segmented
							size="sm"
							options={SPLIT_OPTIONS}
							value={split}
							onChange={setSplit}
							aria-label="Split by"
						/>
					}
					stale={query.stale}
				>
					<QueryView query={query} skeleton={<ChartSkeleton height={280} />} isEmpty={isEmpty} empty={empty}>
						{() => {
							if (!view) return null;
							const series = split === "model" ? view.modelSeries : view.componentSeries;
							return (
								<div className="stack" style={{ gap: 12 }}>
									<Chart
										slots={view.buckets.length}
										tickLabel={i => LOCAL_DAY.format(view.buckets[i])}
										tooltipTitle={i => LOCAL_DAY_LONG.format(view.buckets[i])}
										series={series}
										hidden={hidden}
										height={280}
										format={v => formatCost(v, Number.isInteger(v) ? 0 : 2)}
										formatTooltip={v => formatCost(v)}
										emptyLabel="No priced usage in this range"
										tooltipExtra={i =>
											view.unpricedPerDay[i] > 0 ? (
												<div className="chart-tooltip-row chart-tooltip-total">
													<span className="chart-tooltip-label">Unpriced requests</span>
													<span className="chart-tooltip-value">
														{formatInteger(view.unpricedPerDay[i])}
													</span>
												</div>
											) : null
										}
									/>
									<Legend
										items={series.map(s => ({
											key: s.key,
											label: s.label,
											color: s.color,
											value: formatCost(sum(s.values)),
										}))}
										hidden={hidden}
										onToggle={toggleSeries}
									/>
								</div>
							);
						}}
					</QueryView>
				</Card>

				<Card index={2} title="Where it went" description="Estimate by billing component" stale={query.stale}>
					<QueryView query={query} skeleton={<ChartSkeleton height={280} />} isEmpty={isEmpty} empty={empty}>
						{() => view && <ComponentBreakdown summary={view.summary} />}
					</QueryView>
				</Card>
			</div>

			<Card
				index={3}
				title="By model"
				description="Estimate per model with its uncached input, output and cache split"
				stale={query.stale}
				flush
			>
				<QueryView query={query} skeleton={<TableSkeleton rows={8} />} isEmpty={isEmpty} empty={empty}>
					{() =>
						view && (
							<Table
								rows={view.summary.models}
								rowKey={row => row.key}
								columns={columns}
								initialSort={{ key: "cost", dir: "desc" }}
								limit={20}
							/>
						)
					}
				</QueryView>
			</Card>

			<Card
				index={4}
				title="Unpriced"
				description="Remaining requests with no recorded or catalog price, by canonical model, upstream provider, route and reason. Their cost is unknown, not $0, and is excluded from every estimate."
				actions={
					<span className="row costs-provenance-legend" style={{ gap: 4 }}>
						{PROVENANCES.map(provenance => (
							<ProvenanceBadge key={provenance} provenance={provenance} />
						))}
					</span>
				}
				flush
				stale={unpriced.stale}
			>
				<QueryView
					query={unpriced}
					skeleton={<TableSkeleton rows={6} />}
					isEmpty={rows => rows.length === 0}
					empty={<EmptyState title="Every request in this range is priced" />}
				>
					{rows => <UnpricedModels rows={rows} />}
				</QueryView>
			</Card>
		</div>
	);
}

function UnpricedModels({ rows }: { rows: readonly UnpricedModelStats[] }) {
	const reasons = useMemo(() => summarizeUnpricedReasons(rows), [rows]);
	return (
		<>
			<div className="costs-reasons">
				{reasons.map(entry => (
					<span key={entry.reason} className="costs-reason" title={`${formatInteger(entry.models)} model rows`}>
						<span>{entry.reason}</span>
						<span className="num dim">{formatInteger(entry.requests)}</span>
					</span>
				))}
			</div>
			<Table
				rows={rows}
				rowKey={row => `${row.provider}\u0000${row.model}\u0000${row.route}\u0000${row.reason ?? ""}`}
				columns={UNPRICED_COLUMNS}
				initialSort={{ key: "requests", dir: "desc" }}
				limit={15}
				dense
			/>
		</>
	);
}

const UNPRICED_COLUMNS: readonly Column<UnpricedModelStats>[] = [
	{
		key: "model",
		header: "Model",
		sort: row => row.model,
		render: row => <LabelCell primary={<span className="mono">{row.model}</span>} secondary={row.provider} />,
	},
	{
		key: "route",
		header: "Route",
		sort: row => row.route,
		render: row => <span className="mono muted">{formatRoute(row.route)}</span>,
	},
	{
		key: "reason",
		header: "Reason",
		title: "Why the pricer refused to price these requests",
		sort: row => row.reason ?? "",
		render: row => (
			<span
				className="muted truncate"
				title={provenanceTitle("unpriced", row.reason)}
				style={{ display: "block", maxWidth: 320 }}
			>
				{row.reason ?? "No reason recorded"}
			</span>
		),
	},
	{
		key: "requests",
		header: "Requests",
		align: "right",
		sort: row => row.requests,
		render: row => <span className="num">{formatInteger(row.requests)}</span>,
	},
	{
		key: "tokens",
		header: "Tokens",
		align: "right",
		sort: row => row.totalTokens,
		render: row => <span className="num">{formatCompact(row.totalTokens)}</span>,
	},
	{
		key: "last",
		header: "Last seen",
		align: "right",
		sort: row => row.lastTimestamp,
		render: row => (
			<span className="muted" title={formatTimestamp(row.lastTimestamp)}>
				{formatRelativeTime(row.lastTimestamp)}
			</span>
		),
	},
];

interface CostsView {
	summary: CostSummaryView;
	/** Chart color of each individually plotted model; the rest share "Other" gray. */
	swatches: Map<string, string>;
	buckets: number[];
	dailyTotals: number[];
	unpricedPerDay: number[];
	modelSeries: ChartSeries[];
	componentSeries: ChartSeries[];
	maxModelCost: number;
}

function buildCostsView(data: CostDashboardStats, range: TimeRange): CostsView {
	const points = data.costSeries;
	const summary = buildCostSummary(points);
	const colors = buildModelColorLookup(
		summary.models.map(m => ({ model: m.model, provider: m.provider, totalRequests: m.requests })),
	);
	const byKey = new Map(summary.models.map(m => [m.key, m]));
	const buckets = bucketAxis(
		range,
		points.map(p => p.timestamp),
		DAY_MS,
	);
	// Zero slots become gaps so the tooltip lists only what was spent that day.
	const modelSeries = pivotSeries(points, {
		buckets,
		key: p => modelKey(p.model, p.provider),
		label: key => byKey.get(key)?.model ?? key,
		value: p => p.cost,
		limit: MODEL_LIMIT,
		colors,
	}).map(s => ({ ...s, values: s.values.map(v => v || null) }));
	// Colors follow request rank (shared with the Models page); the top models by
	// cost can include ranks that wrap onto the same hue, so recolor repeats.
	const used = new Set<string>();
	for (const s of modelSeries) {
		if (s.key === "__other__") continue;
		if (used.has(s.color)) s.color = SERIES_COLORS.find(c => !used.has(c)) ?? s.color;
		used.add(s.color);
	}
	return {
		summary,
		swatches: new Map(modelSeries.filter(s => s.key !== "__other__").map(s => [s.key, s.color])),
		buckets,
		dailyTotals: densify(points, buckets, p => p.cost),
		unpricedPerDay: densify(points, buckets, p => p.unpricedRequests),
		modelSeries,
		componentSeries: COMPONENTS.map(c => ({
			key: c.key,
			label: c.label,
			color: c.color,
			values: densify(points, buckets, p => p[c.key]).map(v => v || null),
		})),
		maxModelCost: summary.models[0]?.cost ?? 0,
	};
}

function CostStats({ view, stale }: { view: CostsView; stale: boolean }) {
	const { summary } = view;
	const pricedRequests = summary.requests - summary.unpricedRequests;
	const top = summary.topModel;
	return (
		<div data-stale={stale}>
			<StatGrid min={180}>
				<Stat
					label="API-equivalent estimate"
					title="What this usage would cost at public API rates"
					value={formatEstimatedCost(summary.totalCost, summary.unpricedRequests)}
					hint={`${formatInteger(summary.requests)} requests`}
					spark={view.dailyTotals}
					sparkColor="var(--chart-secondary)"
				/>
				<Stat
					label="Average per day"
					title="Estimate ÷ days with any usage"
					value={formatEstimatedCost(summary.avgDailyCost, summary.unpricedRequests)}
					hint={`over ${formatInteger(summary.activeDays)} active day${summary.activeDays === 1 ? "" : "s"}`}
				/>
				<Stat
					label="Top model"
					title={top ? `${top.model} (${top.provider})` : undefined}
					value={top ? top.model : "–"}
					hint={top ? `${formatCost(top.cost)} · ${formatPercent(top.share)} of estimate` : "Nothing priced yet"}
				/>
				<Stat
					label="Per priced request"
					title="Estimate ÷ requests that have a public price"
					value={pricedRequests > 0 ? formatUnitCost(summary.totalCost / pricedRequests) : "–"}
					hint={`${formatInteger(pricedRequests)} priced`}
				/>
				<Stat
					label="Unpriced requests"
					title="Subscription usage with no public-equivalent price; excluded from the estimate"
					value={formatInteger(summary.unpricedRequests)}
					hint={summary.unpricedRequests > 0 ? "excluded from the estimate" : "all usage priced"}
				/>
			</StatGrid>
		</div>
	);
}

function ComponentBreakdown({ summary }: { summary: CostSummaryView }) {
	return (
		<div className="stack" style={{ gap: 14 }}>
			<ShareBar
				height={10}
				segments={COMPONENTS.map(c => ({ key: c.key, label: c.label, value: summary[c.key], color: c.color }))}
			/>
			<div className="costs-components">
				{COMPONENTS.map(c => (
					<div key={c.key} className="costs-component-row">
						<span className="row">
							<Swatch color={c.color} />
							{c.label}
						</span>
						<span className="num">{formatCost(summary[c.key])}</span>
						<span className="num dim costs-component-share">
							{summary.totalCost > 0 ? formatPercent(summary[c.key] / summary.totalCost) : "–"}
						</span>
					</div>
				))}
				<div className="costs-component-row costs-component-total">
					<span>Total</span>
					<span className="num">{formatEstimatedCost(summary.totalCost, summary.unpricedRequests)}</span>
					<span className="costs-component-share" />
				</div>
			</div>
			{summary.unpricedRequests > 0 && (
				<p className="micro dim">
					{formatInteger(summary.unpricedRequests)} unpriced subscription request
					{summary.unpricedRequests === 1 ? " is" : "s are"} not included.
				</p>
			)}
		</div>
	);
}

function buildCostColumns(view: CostsView): Column<CostModelRow>[] {
	const componentColumns: Column<CostModelRow>[] = COMPONENTS.map(c => ({
		key: c.key,
		header: c.label,
		align: "right",
		sort: row => row[c.key],
		render: row => <span className="num">{formatCost(row[c.key])}</span>,
	}));
	return [
		{
			key: "model",
			header: "Model",
			sort: row => row.model,
			render: row => (
				<LabelCell
					lead={<Swatch color={view.swatches.get(row.key) ?? OTHER_COLOR} />}
					primary={<span className="mono">{row.model}</span>}
					secondary={row.provider}
				/>
			),
		},
		{
			key: "requests",
			header: "Requests",
			align: "right",
			sort: row => row.requests,
			render: row => <span className="num">{formatInteger(row.requests)}</span>,
		},
		{
			key: "cost",
			header: "Estimate",
			title: "API-equivalent estimate at public rates",
			align: "right",
			sort: row => row.cost,
			render: row => (
				<MeterCell
					value={row.cost}
					max={view.maxModelCost}
					display={formatEstimatedCost(row.cost, row.unpricedRequests)}
					color={view.swatches.get(row.key) ?? OTHER_COLOR}
				/>
			),
		},
		{
			key: "share",
			header: "Share",
			align: "right",
			sort: row => row.share,
			render: row => <span className="num muted">{row.cost > 0 ? formatPercent(row.share) : "–"}</span>,
		},
		{
			key: "split",
			header: "Split",
			title: "Uncached input · output · cache read · cache write",
			width: 150,
			render: row =>
				row.cost > 0 ? (
					<ShareBar
						segments={COMPONENTS.map(c => ({ key: c.key, label: c.label, value: row[c.key], color: c.color }))}
					/>
				) : (
					<span className="dim">–</span>
				),
		},
		...componentColumns,
		{
			key: "perRequest",
			header: "Per request",
			title: "Estimate ÷ priced requests",
			align: "right",
			sort: row => (row.requests > row.unpricedRequests ? row.cost / (row.requests - row.unpricedRequests) : -1),
			render: row => (
				<span className="num">
					{row.requests > row.unpricedRequests
						? formatUnitCost(row.cost / (row.requests - row.unpricedRequests))
						: "–"}
				</span>
			),
		},
		{
			key: "unpriced",
			header: "Unpriced",
			title: "Requests with no public-equivalent price",
			align: "right",
			sort: row => row.unpricedRequests,
			render: row =>
				row.unpricedRequests > 0 ? (
					<span className="num tone-warn">{formatInteger(row.unpricedRequests)}</span>
				) : (
					<span className="num dim">–</span>
				),
		},
	];
}

/** Per-request cost; amounts below the 4-digit precision read as a bound instead of "$0.0000". */
function formatUnitCost(value: number): string {
	return value > 0 && value < 0.0001 ? "<$0.0001" : formatCost(value);
}

function sum(values: readonly (number | null)[]): number {
	let total = 0;
	for (const v of values) total += v ?? 0;
	return total;
}
