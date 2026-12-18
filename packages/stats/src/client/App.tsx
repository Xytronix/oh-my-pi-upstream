import { useCallback, useRef, useState } from "react";
import type { DashboardSection } from "./app/nav";
import { Shell } from "./app/Shell";
import { LiveProvider } from "./data/live";
import { sessionsHash, useHashRoute } from "./data/useHashRoute";
import {
	CostsRoute,
	ErrorsRoute,
	FrustrationRoute,
	GainRoute,
	GatewayRoute,
	ModelsRoute,
	OverviewRoute,
	ProjectsRoute,
	ProvidersRoute,
	RequestsRoute,
	SessionsRoute,
	SpotlightRoute,
	ToolsRoute,
	TracesRoute,
} from "./routes";
import { RequestDrawer } from "./ui/RequestDrawer";
import { SessionDrawer } from "./ui/SessionDrawer";

export default function App() {
	return (
		<LiveProvider>
			<Dashboard />
		</LiveProvider>
	);
}

function Dashboard() {
	const hashRoute = useHashRoute();
	const {
		section,
		setSection,
		range,
		setRange,
		sources,
		setSources,
		host,
		setHost,
		route,
		setRoute,
		session,
		setSession,
		list,
		setList,
		sessionId,
		setSessionId,
	} = hashRoute;
	const [selectedRequestId, setSelectedRequestId] = useState<number | null>(null);
	// Stable identity so the drawer's effects don't tear down on every render.
	const closeDrawer = useCallback(() => setSelectedRequestId(null), []);
	const closeSessionDrawer = useCallback(() => setSessionId(null), [setSessionId]);
	const scope = { range, sources, route, host };

	// Visited pages stay mounted (hidden) so revisits are instant and keep their
	// scroll-independent UI state; only the active page fetches (`active`).
	const mounted = useRef(new Set<DashboardSection>());
	mounted.current.add(section);

	const render = (target: DashboardSection) => {
		const active = target === section;
		switch (target) {
			case "overview":
				return (
					<OverviewRoute
						active={active}
						range={range}
						sources={sources}
						route={route}
						onRequestClick={setSelectedRequestId}
					/>
				);
			case "requests":
				return (
					<RequestsRoute
						active={active}
						range={range}
						sources={sources}
						route={route}
						onRequestClick={setSelectedRequestId}
					/>
				);
			case "errors":
				return (
					<ErrorsRoute
						active={active}
						range={range}
						sources={sources}
						route={route}
						onRequestClick={setSelectedRequestId}
					/>
				);
			case "sessions":
				return (
					<SessionsRoute
						active={active}
						scope={scope}
						list={list}
						onListChange={setList}
						selectedSessionId={sessionId}
						onOpenSession={setSessionId}
					/>
				);
			case "traces":
				return (
					<TracesRoute
						active={active}
						sources={sources}
						route={route}
						session={session}
						onOpenSession={setSession}
					/>
				);
			case "models":
				return <ModelsRoute active={active} range={range} sources={sources} route={route} />;
			case "providers":
				return <ProvidersRoute active={active} range={range} sources={sources} route={route} />;
			case "gateway":
				return <GatewayRoute active={active} range={range} sources={sources} route={route} />;
			case "costs":
				return <CostsRoute active={active} range={range} sources={sources} route={route} />;
			case "tools":
				return <ToolsRoute active={active} range={range} sources={sources} route={route} />;
			case "frustration":
				return <FrustrationRoute active={active} range={range} sources={sources} route={route} />;
			case "projects":
				return (
					<ProjectsRoute
						active={active}
						scope={scope}
						list={list}
						onListChange={setList}
						sessionsHref={project => sessionsHash(hashRoute, { project })}
					/>
				);
			case "gain":
				return <GainRoute active={active} range={range} sources={sources} route={route} />;
			case "spotlight":
				return <SpotlightRoute active={active} range={range} />;
		}
	};

	return (
		<>
			<Shell
				section={section}
				onSectionChange={setSection}
				range={range}
				onRangeChange={setRange}
				sources={sources}
				onSourcesChange={setSources}
				host={host}
				onHostChange={setHost}
				route={route}
				onRouteChange={setRoute}
			>
				{[...mounted.current].map(target => (
					<div key={target} hidden={target !== section}>
						{render(target)}
					</div>
				))}
			</Shell>
			<SessionDrawer
				id={sessionId}
				scope={scope}
				onClose={closeSessionDrawer}
				onOpenSession={setSessionId}
				onRequestClick={setSelectedRequestId}
			/>
			<RequestDrawer id={selectedRequestId} onClose={closeDrawer} />
		</>
	);
}
