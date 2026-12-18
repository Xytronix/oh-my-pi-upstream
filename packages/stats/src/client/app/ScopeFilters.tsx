import { useMemo, useState } from "react";
import { getModelDashboardStats, getUnifiedProjects } from "../api";
import { useQuery } from "../data/query";
import { collectModelRoutes, formatRoute, type RouteSelection, routeChoices } from "../data/routes";
import { EMPTY_LIST_QUERY, type HostSelection } from "../data/session-query";
import type { SourceSelection } from "../data/sources";
import type { TimeRange } from "../types";

/** Projects sampled for host choices: busiest first, so every active host appears. */
const HOST_SAMPLE = 200;

/** Distinct hosts across project rollups, sorted, plus the selection when the data no longer has it. */
export function hostChoices(projects: readonly { hosts: readonly string[] }[], selected: HostSelection): string[] {
	const hosts = new Set<string>();
	for (const project of projects) for (const host of project.hosts) hosts.add(host);
	if (selected !== null) hosts.add(selected);
	return [...hosts].sort();
}

export interface ScopeFiltersProps {
	range: TimeRange;
	sources: SourceSelection;
	host: HostSelection;
	onHostChange: (host: HostSelection) => void;
	route: RouteSelection;
	onRouteChange: (route: RouteSelection) => void;
	/** Whether the visible page lists hosts, so host choices are worth loading eagerly. */
	hostScoped: boolean;
}

/**
 * Host and route selects beside the source filter. Choices come from the data
 * in range: routes from the model aggregates, hosts from project rollups (only
 * loaded once a page or the select needs them).
 */
export function ScopeFilters({
	range,
	sources,
	host,
	onHostChange,
	route,
	onRouteChange,
	hostScoped,
}: ScopeFiltersProps) {
	const [hostsWanted, setHostsWanted] = useState(false);
	const models = useQuery(["models", range, sources, null], ({ signal }) =>
		getModelDashboardStats(range, sources, null, signal),
	);
	const projects = useQuery(
		["scope-hosts", range, sources, route],
		({ signal }) =>
			getUnifiedProjects(
				{ range, sources, route, host: null },
				{ ...EMPTY_LIST_QUERY, sort: "sessions" },
				signal,
				HOST_SAMPLE,
			),
		{ enabled: hostScoped || hostsWanted || host !== null },
	);
	const routes = useMemo(
		() => routeChoices(collectModelRoutes(models.data?.byModel ?? []), route),
		[models.data, route],
	);
	const hosts = useMemo(() => hostChoices(projects.data?.items ?? [], host), [projects.data, host]);

	return (
		<div className="scope-filters">
			<select
				className="input scope-select"
				data-active={host !== null}
				value={host ?? ""}
				onChange={e => onHostChange(e.target.value || null)}
				onFocus={() => setHostsWanted(true)}
				onPointerDown={() => setHostsWanted(true)}
				aria-label="Host"
				title="Host: filters the Sessions and Projects pages"
			>
				<option value="">All hosts</option>
				{hosts.map(value => (
					<option key={value} value={value}>
						{value}
					</option>
				))}
				{hosts.length === 0 && projects.loading && (hostScoped || hostsWanted) && (
					<option disabled value="__loading">
						Loading hosts…
					</option>
				)}
			</select>
			<select
				className="input scope-select"
				data-active={route !== null}
				value={route ?? ""}
				onChange={e => onRouteChange(e.target.value || null)}
				aria-label="Route"
				title="Gateway route: the ordered hops a request crossed"
			>
				<option value="">All routes</option>
				{routes.map(value => (
					<option key={value} value={value}>
						{formatRoute(value)}
					</option>
				))}
			</select>
		</div>
	);
}
