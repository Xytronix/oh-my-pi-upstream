import { SOURCE_META, type SourceSelection, STATS_SOURCES, toggleSource } from "../data/sources";

export interface SourceFilterProps {
	value: SourceSelection;
	onChange: (value: SourceSelection) => void;
}

/**
 * Multi-select usage source toggle styled like `Segmented`. Picking a source
 * from "All" narrows to it; further picks add or remove sources.
 */
export function SourceFilter({ value, onChange }: SourceFilterProps) {
	return (
		<div className="segmented source-filter" data-multi="true" role="group" aria-label="Usage sources">
			<button
				type="button"
				className="segmented-option"
				data-active={value === null}
				aria-pressed={value === null}
				title="Every source, each request counted once"
				onClick={() => onChange(null)}
			>
				All
			</button>
			{STATS_SOURCES.map(source => {
				const active = value?.includes(source) ?? false;
				const meta = SOURCE_META[source];
				return (
					<button
						key={source}
						type="button"
						className="segmented-option"
						data-active={active}
						aria-pressed={active}
						title={meta.description}
						onClick={() => onChange(toggleSource(value, source))}
					>
						<span className="swatch" style={{ background: meta.color }} />
						{meta.label}
					</button>
				);
			})}
		</div>
	);
}
