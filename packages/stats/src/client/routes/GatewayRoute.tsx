import { Info } from "lucide-react";
import { useMemo, useState } from "react";
import { getGatewayStats } from "../api";
import { BarList, ShareBar } from "../charts";
import { OTHER_COLOR } from "../data/colors";
import { formatDurationMs, formatInteger, formatPercent } from "../data/formatters";
import {
	buildGatewaySubsets,
	formatMeasuredCompact,
	formatObservedCost,
	type GatewaySubset,
	gatewayClientLabel,
	gatewayStatusTone,
} from "../data/gateway";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import { formatRoute, type RouteSelection } from "../data/routes";
import { describeSources, type SourceSelection } from "../data/sources";
import type {
	GatewayClientStats,
	GatewayModelStats,
	GatewayProviderStats,
	GatewayStats,
	GatewayTotals,
	GatewayVirtualKeyStats,
	TimeRange,
} from "../types";
import {
	Badge,
	Card,
	ChartSkeleton,
	type Column,
	EmptyState,
	LabelCell,
	MeterCell,
	PageHeader,
	QueryView,
	Segmented,
	Stat,
	StatGrid,
	Swatch,
	Table,
	TableSkeleton,
	type Tone,
} from "../ui";
import "./gateway.css";

export interface GatewayRouteProps {
	active: boolean;
	range: TimeRange;
	sources: SourceSelection;
	route: RouteSelection;
}

type ClientSplit = "client" | "key";
type ModelSplit = "model" | "provider";

const CLIENT_OPTIONS = [
	{ value: "client" as const, label: "Client" },
	{ value: "key" as const, label: "Virtual key" },
];

const MODEL_OPTIONS = [
	{ value: "model" as const, label: "Model" },
	{ value: "provider" as const, label: "Provider" },
];

const TONE_COLOR: Record<Tone, string> = {
	ok: "var(--ok)",
	bad: "var(--bad)",
	warn: "var(--warn)",
	accent: "var(--accent)",
	neutral: OTHER_COLOR,
};

/** Rows shown before "Show more" in the breakdown tables. */
const TABLE_LIMIT = 20;
/** Status and request-class bars shown before folding the rest away. */
const BAR_LIMIT = 10;

export function GatewayRoute({ active, range, sources, route }: GatewayRouteProps) {
	const query = useQuery(
		["gateway", range, sources, route],
		({ signal }) => getGatewayStats(range, sources, route, signal),
		{
			enabled: active,
		},
	);
	const [clientSplit, setClientSplit] = useState<ClientSplit>("client");
	const [modelSplit, setModelSplit] = useState<ModelSplit>("model");
	const meta = rangeMeta(range);
	const isEmpty = (data: GatewayStats) => data.totals.totalRequests === 0;
	const empty = <EmptyState title={`No gateway requests in ${meta.windowLabel}`} />;

	return (
		<div className="page">
			<PageHeader
				title="Gateway"
				description={`Every request the gateway observed in ${meta.windowLabel}${sources === null ? "" : `, attributed to ${describeSources(sources)}`}${route === null ? "" : `, via ${formatRoute(route)}`}.`}
				actions={<Badge tone="accent">View · not additive</Badge>}
			/>

			<div className="gateway-notice rise" role="note">
				<Info size={15} />
				<p>
					<strong>Gateway view.</strong> Linked and excluded requests are not added to the dashboard totals: linked
					requests are already counted once under their omp or AgentsView journal, and excluded requests are never
					counted. Only gateway-only requests appear in the totals, as the Gateway source.
					{sources !== null &&
						" With a source filter, a request belongs to its linked or promoted message's source; unmatched requests belong to Gateway."}
				</p>
			</div>

			<QueryView
				query={query}
				skeleton={<ChartSkeleton height={112} />}
				isEmpty={isEmpty}
				empty={<Card>{empty}</Card>}
			>
				{data => (
					<div data-stale={query.stale}>
						<GatewaySummary data={data} />
					</div>
				)}
			</QueryView>

			<Card
				index={1}
				title="Accounting"
				description="How each observed request enters the dashboard totals. Costs are the raw charges the gateway observed."
				flush
				stale={query.stale}
			>
				<QueryView query={query} skeleton={<TableSkeleton rows={4} />} isEmpty={isEmpty} empty={empty}>
					{data => <AccountingTable totals={data.totals} />}
				</QueryView>
			</Card>

			<div className="grid grid-2">
				<Card
					index={2}
					title="Upstream status"
					description="Raw gateway status and stop reason"
					stale={query.stale}
				>
					<QueryView query={query} skeleton={<ChartSkeleton height={200} />} isEmpty={isEmpty} empty={empty}>
						{data => (
							<BarList
								items={data.byStatus.slice(0, BAR_LIMIT).map(row => {
									const tone = gatewayStatusTone(row.status);
									return {
										key: `${row.status ?? ""}\u0000${row.stopReason ?? ""}`,
										label: (
											<span className="row" style={{ gap: 8 }}>
												<Badge tone={tone}>{row.status ?? "unknown"}</Badge>
												{row.stopReason !== null && (
													<span className="mono muted truncate">{row.stopReason}</span>
												)}
											</span>
										),
										value: row.totalRequests,
										color: TONE_COLOR[tone],
									};
								})}
							/>
						)}
					</QueryView>
				</Card>

				<Card
					index={3}
					title="Request classes"
					description="Classification that decides which requests may become canonical usage"
					stale={query.stale}
				>
					<QueryView query={query} skeleton={<ChartSkeleton height={200} />} isEmpty={isEmpty} empty={empty}>
						{data => (
							<BarList
								items={data.byRequestClass.slice(0, BAR_LIMIT).map(row => ({
									key: row.requestClass,
									label: <span className="mono">{row.requestClass}</span>,
									value: row.totalRequests,
									display:
										row.unjournaledRequests > 0
											? `${formatInteger(row.totalRequests)} · ${formatInteger(row.unjournaledRequests)} excluded`
											: formatInteger(row.totalRequests),
								}))}
							/>
						)}
					</QueryView>
				</Card>
			</div>

			<Card
				index={4}
				title="Clients"
				description="Who sent the traffic, by app and user agent or by virtual key"
				actions={
					<Segmented
						size="sm"
						aria-label="Group clients by"
						options={CLIENT_OPTIONS}
						value={clientSplit}
						onChange={setClientSplit}
					/>
				}
				flush
				stale={query.stale}
			>
				<QueryView query={query} skeleton={<TableSkeleton rows={8} />} isEmpty={isEmpty} empty={empty}>
					{data =>
						clientSplit === "client" ? (
							<ClientTable rows={data.byClient} />
						) : (
							<VirtualKeyTable rows={data.byVirtualKey} />
						)
					}
				</QueryView>
			</Card>

			<Card
				index={5}
				title="Providers and models"
				description="Requested model as the gateway recorded it"
				actions={
					<Segmented
						size="sm"
						aria-label="Group by"
						options={MODEL_OPTIONS}
						value={modelSplit}
						onChange={setModelSplit}
					/>
				}
				flush
				stale={query.stale}
			>
				<QueryView query={query} skeleton={<TableSkeleton rows={8} />} isEmpty={isEmpty} empty={empty}>
					{data =>
						modelSplit === "model" ? <ModelTable rows={data.byModel} /> : <ProviderTable rows={data.byProvider} />
					}
				</QueryView>
			</Card>
		</div>
	);
}

function GatewaySummary({ data }: { data: GatewayStats }) {
	const { totals, latency, upstreamLatency } = data;
	const failures = totals.clientSideFailureAfterGatewaySuccessRequests;
	return (
		<StatGrid min={170}>
			<Stat
				label="Observed requests"
				title="Every gateway request in range, including linked and excluded ones; not added to dashboard totals"
				value={formatInteger(totals.totalRequests)}
				hint={`${formatInteger(totals.gatewayOnlyRequests)} gateway-only`}
			/>
			<Stat
				label="Observed cost"
				title="Raw charges the gateway reported for these requests"
				value={formatObservedCost(totals.totalCost)}
				hint="not additive"
			/>
			<Stat
				label="Tokens"
				title="Gateway prompt counts include cached input"
				value={formatMeasuredCompact(totals.totalTokens)}
				hint={
					totals.unknownTokenRequests > 0
						? `${formatInteger(totals.unknownTokenRequests)} without counts`
						: "all requests measured"
				}
			/>
			<Stat
				label="Latency p50"
				title="Nearest-rank median of gateway latency"
				value={formatDurationMs(latency.p50)}
				hint={`upstream ${formatDurationMs(upstreamLatency.p50)}`}
			/>
			<Stat
				label="Latency p95"
				title="Nearest-rank 95th percentile of gateway latency"
				value={formatDurationMs(latency.p95)}
				hint={`upstream ${formatDurationMs(upstreamLatency.p95)}`}
			/>
			<Stat
				label="Client-side failures"
				title={`The gateway reported success, but the linked journal ended in an error or abort${
					totals.linkedRequests > 0
						? ` (${formatPercent(failures / totals.linkedRequests)} of linked requests)`
						: ""
				}`}
				value={formatInteger(failures)}
				hint="after gateway success"
			/>
		</StatGrid>
	);
}

function AccountingTable({ totals }: { totals: GatewayTotals }) {
	const subsets = useMemo(() => buildGatewaySubsets(totals), [totals]);
	const columns = useMemo<Column<GatewaySubset>[]>(() => {
		const max = Math.max(0, ...subsets.map(subset => subset.requests));
		return [
			{
				key: "subset",
				header: "Subset",
				render: subset => (
					<LabelCell
						lead={<Swatch color={subset.color} />}
						primary={subset.label}
						secondary={subset.description}
					/>
				),
			},
			{
				key: "requests",
				header: "Requests",
				align: "right",
				width: 180,
				render: subset => (
					<MeterCell
						value={subset.requests}
						max={max}
						display={formatInteger(subset.requests)}
						color={subset.color}
					/>
				),
			},
			{
				key: "share",
				header: "Share",
				align: "right",
				render: subset => (
					<span className="num muted">
						{totals.totalRequests > 0 ? formatPercent(subset.requests / totals.totalRequests) : "–"}
					</span>
				),
			},
			{
				key: "cost",
				header: "Observed cost",
				align: "right",
				render: subset => (
					<span className="num">{subset.requests === 0 ? "–" : formatObservedCost(subset.observedCost)}</span>
				),
			},
			{
				key: "accounting",
				header: "Dashboard totals",
				align: "right",
				render: subset => <Badge tone={subset.accountingTone}>{subset.accounting}</Badge>,
			},
		];
	}, [subsets, totals.totalRequests]);
	return (
		<div className="stack" style={{ gap: 0 }}>
			<div className="gateway-share">
				<ShareBar
					segments={subsets.map(subset => ({
						key: subset.key,
						label: subset.label,
						value: subset.requests,
						color: subset.color,
					}))}
				/>
			</div>
			<Table rows={subsets} rowKey={subset => subset.key} columns={columns} dense />
		</div>
	);
}

/** Request, accounting and latency columns shared by every breakdown table. */
function totalsColumns<T extends GatewayTotals>(rows: readonly T[]): Column<T>[] {
	const max = Math.max(0, ...rows.map(row => row.totalRequests));
	return [
		{
			key: "requests",
			header: "Requests",
			align: "right",
			width: 150,
			sort: row => row.totalRequests,
			render: row => <MeterCell value={row.totalRequests} max={max} display={formatInteger(row.totalRequests)} />,
		},
		{
			key: "linked",
			header: "Linked",
			title: "Counted under their journal's source",
			align: "right",
			sort: row => row.linkedRequests,
			render: row => <CountCell value={row.linkedRequests} />,
		},
		{
			key: "gatewayOnly",
			header: "Gateway-only",
			title: "Counted as the Gateway source",
			align: "right",
			sort: row => row.gatewayOnlyRequests,
			render: row => <CountCell value={row.gatewayOnlyRequests} />,
		},
		{
			key: "excluded",
			header: "Excluded",
			title: "Journaled-client requests no journal recorded; never counted",
			align: "right",
			sort: row => row.unjournaledRequests,
			render: row => <CountCell value={row.unjournaledRequests} />,
		},
		{
			key: "cost",
			header: "Observed cost",
			align: "right",
			sort: row => row.totalCost ?? -1,
			render: row => <span className="num">{formatObservedCost(row.totalCost)}</span>,
		},
		{
			key: "latency",
			header: "Avg latency",
			align: "right",
			sort: row => row.avgLatency ?? -1,
			render: row => <span className="num muted">{formatDurationMs(row.avgLatency)}</span>,
		},
		{
			key: "clientFailures",
			header: "Client failures",
			title: "Gateway success, but the linked journal ended in an error or abort",
			align: "right",
			sort: row => row.clientSideFailureAfterGatewaySuccessRequests,
			render: row => <CountCell value={row.clientSideFailureAfterGatewaySuccessRequests} tone="bad" />,
		},
	];
}

function CountCell({ value, tone }: { value: number; tone?: "bad" }) {
	if (value === 0) return <span className="num dim">0</span>;
	return <span className={tone === "bad" ? "num tone-bad" : "num"}>{formatInteger(value)}</span>;
}

const BREAKDOWN_SORT = { key: "requests", dir: "desc" } as const;

function ClientTable({ rows }: { rows: readonly GatewayClientStats[] }) {
	const columns = useMemo<Column<GatewayClientStats>[]>(
		() => [
			{
				key: "client",
				header: "Client",
				sort: row => gatewayClientLabel(row).primary.toLowerCase(),
				render: row => {
					const label = gatewayClientLabel(row);
					return <LabelCell primary={label.primary} secondary={<span className="mono">{label.secondary}</span>} />;
				},
			},
			...totalsColumns(rows),
		],
		[rows],
	);
	return (
		<Table
			rows={rows}
			rowKey={row => `${row.app ?? ""}\u0000${row.userAgent ?? ""}\u0000${row.virtualKeyName ?? ""}`}
			columns={columns}
			initialSort={BREAKDOWN_SORT}
			limit={TABLE_LIMIT}
			dense
		/>
	);
}

function VirtualKeyTable({ rows }: { rows: readonly GatewayVirtualKeyStats[] }) {
	const columns = useMemo<Column<GatewayVirtualKeyStats>[]>(
		() => [
			{
				key: "key",
				header: "Virtual key",
				sort: row => (row.virtualKeyName ?? "").toLowerCase(),
				render: row =>
					row.virtualKeyName === null ? (
						<span className="dim">No virtual key</span>
					) : (
						<span className="cell-primary">{row.virtualKeyName}</span>
					),
			},
			...totalsColumns(rows),
		],
		[rows],
	);
	return (
		<Table
			rows={rows}
			rowKey={row => row.virtualKeyName ?? ""}
			columns={columns}
			initialSort={BREAKDOWN_SORT}
			limit={TABLE_LIMIT}
			dense
		/>
	);
}

function ModelTable({ rows }: { rows: readonly GatewayModelStats[] }) {
	const columns = useMemo<Column<GatewayModelStats>[]>(
		() => [
			{
				key: "model",
				header: "Model",
				sort: row => (row.model ?? "").toLowerCase(),
				render: row => (
					<LabelCell
						primary={<span className="mono">{row.model ?? "unknown"}</span>}
						secondary={row.provider ?? "unknown provider"}
					/>
				),
			},
			...totalsColumns(rows),
		],
		[rows],
	);
	return (
		<Table
			rows={rows}
			rowKey={row => `${row.model ?? ""}\u0000${row.provider ?? ""}`}
			columns={columns}
			initialSort={BREAKDOWN_SORT}
			limit={TABLE_LIMIT}
			dense
		/>
	);
}

function ProviderTable({ rows }: { rows: readonly GatewayProviderStats[] }) {
	const columns = useMemo<Column<GatewayProviderStats>[]>(
		() => [
			{
				key: "provider",
				header: "Provider",
				sort: row => (row.provider ?? "").toLowerCase(),
				render: row => <span className="mono cell-primary">{row.provider ?? "unknown"}</span>,
			},
			...totalsColumns(rows),
		],
		[rows],
	);
	return (
		<Table
			rows={rows}
			rowKey={row => row.provider ?? ""}
			columns={columns}
			initialSort={BREAKDOWN_SORT}
			limit={TABLE_LIMIT}
			dense
		/>
	);
}
