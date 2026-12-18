/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The thinking level selector: the configured levels the model offers, each
 * with a depth meter (off empty to max full; non-depth modes have none).
 */
import { Effort, STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import { AUTO_THINKING, getConfiguredThinkingLevelMetadata } from "../../../thinking/levels";
import type { ConfiguredThinkingLevel } from "../../../utils/render-utils";
import { SelectSheet } from "./select-sheet";

export interface ThinkingSelectorProps {
	readonly current: ConfiguredThinkingLevel | undefined;
	readonly levels: readonly ConfiguredThinkingLevel[];
	/** The model's effort support is unknown: label manual levels as unverified. */
	readonly unverified?: boolean;
	onSelect(level: ConfiguredThinkingLevel): void;
	onCancel(): void;
}

export function ThinkingSelector(props: ThinkingSelectorProps): JSXNode {
	const items: TspPickerItem[] = props.levels.map(level => {
		const meta = getConfiguredThinkingLevelMetadata(level);
		const unverifiedLevel = props.unverified && level !== AUTO_THINKING && level !== "off" && level !== "inherit";
		const item: TspPickerItem = unverifiedLevel
			? {
					id: meta.value,
					label: `${meta.label} (unverified)`,
					detail: "Manual choice; provider support is unverified and may be rejected",
				}
			: { id: meta.value, label: meta.label, detail: meta.description };
		if (level === AUTO_THINKING || level === Effort.Persistent) return item;
		const depth =
			level === "off" || level === "inherit" ? 0 : (STANDARD_EFFORTS.indexOf(level) + 1) / STANDARD_EFFORTS.length;
		return { ...item, facts: { depth } };
	});
	return (
		<SelectSheet
			title={props.unverified ? "Thinking level (unverified)" : "Thinking level"}
			icon="brain"
			noun="levels"
			items={items}
			current={props.current ? [props.current] : []}
			columns={[{ id: "depth", format: "bar" }]}
			term={{ title: props.unverified ? "Thinking Level (unverified)" : "Thinking Level", hint: null }}
			onPick={id => props.onSelect(id as ConfiguredThinkingLevel)}
			onCancel={props.onCancel}
		/>
	);
}
