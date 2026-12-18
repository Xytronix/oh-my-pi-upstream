/** @jsxImportSource @oh-my-pi/pi-tui */
/** A tree row's text as Tern is sent it: one line, each line break of the entry a space (a blank line: two). */
import { expect, test } from "bun:test";
import type { TspPickerItem } from "@oh-my-pi/pi-wire";
import {
	TreeSelector,
	type TreeSelectorNode,
	type TreeSelectorProps,
} from "../../../../src/ui/overlays/pickers/tree-selector";
import { mountOverlay } from "../../../helpers/overlay-terminal";

/** The first row's text for a single-entry tree. */
function firstRowText(entry: Record<string, unknown>, filter?: TreeSelectorProps["initialFilterMode"]): string {
	const root: TreeSelectorNode = { entry: entry as unknown as TreeSelectorNode["entry"], children: [] };
	const term = mountOverlay(
		() => (
			<TreeSelector
				roots={[root]}
				currentLeafId="e0"
				terminalHeight={30}
				onSelect={() => {}}
				onCancel={() => {}}
				{...(filter ? { initialFilterMode: filter } : {})}
			/>
		),
		{ columns: 80, rows: 30 },
	);
	try {
		// The focused node is the tree selector's picker; its props carry the rows Tern is sent.
		const props = term.surface.focused()!.props() as { items: readonly TspPickerItem[] };
		const label = props.items[0]!.label;
		return typeof label === "string" ? label : label.map(span => span.t).join("");
	} finally {
		term.dispose();
	}
}

test("a tree row keeps the entry's blank line as two spaces and expands its tabs", () => {
	const text = firstRowText({
		type: "message",
		id: "e0",
		parentId: null,
		timestamp: "2026-01-01T00:00:00Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "# Parity answer\n\nA paragraph\r\nnext\x07" }],
			timestamp: 1,
			stopReason: "stop",
		},
	});
	expect(text).toEndWith("# Parity answer  A paragraph  next");
});

test("a model switch row names each side with the effort it ran at", () => {
	const text = firstRowText(
		{
			type: "model_switch",
			id: "e0",
			parentId: null,
			timestamp: "2026-01-01T00:00:00Z",
			from: "anthropic/claude-sonnet-4-5",
			to: "openrouter/z-ai/glm-4.7@fireworks",
			effortFrom: "xhigh",
			effortTo: "minimal",
			reason: "rate limited",
			kind: "retry",
		},
		"all",
	);
	expect(text).toContain(
		"[model switch: anthropic/claude-sonnet-4-5 · xhigh -> openrouter/z-ai/glm-4.7@fireworks · min]",
	);
});
