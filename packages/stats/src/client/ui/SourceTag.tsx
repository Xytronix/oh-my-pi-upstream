import { SOURCE_META } from "../data/sources";
import type { StatsSource } from "../types";
import { Swatch } from "./Badge";

/** Usage source name with its series color. */
export function SourceTag({ source }: { source: StatsSource }) {
	const meta = SOURCE_META[source];
	return (
		<span className="row" style={{ gap: 6 }} title={meta.description}>
			<Swatch color={meta.color} />
			<span className="truncate">{meta.label}</span>
		</span>
	);
}
