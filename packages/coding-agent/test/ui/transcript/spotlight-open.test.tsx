/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Spotlight notice opens its sheet: a notice with an original carries the `spotlight` action and
 * activates its opener; the transcript mounts it after a shaped result's card, and the terminal draws
 * none of it.
 */
import { describe, expect, it } from "bun:test";
import type { UiNode } from "@oh-my-pi/pi-tui";
import { formatNumber } from "@oh-my-pi/pi-utils";
import type { SpotlightDetails } from "../../../src/tools/details/spotlight";
import { SpotlightPicker } from "../../../src/ui/overlays/pickers/spotlight-picker";
import {
	appliedSpotlightSavings,
	GroupedSpotlightNotice,
	type SpotlightGroupItem,
	SpotlightNotice,
} from "../../../src/ui/transcript/figures/spotlight";
import { createInteractiveModeContext, renderTranscript } from "../../helpers/interactive-mode-context";
import { single } from "./messages/harness";

const SHAPED: SpotlightDetails = {
	tool: "bash",
	steps: ["window"],
	inChars: 48_800,
	outChars: 2_400,
	inTokens: 52_000,
	outTokens: 12_000,
	savedTokens: 40_000,
	original: { url: "local://7.log", lines: 5, start: 1, heat: "1-29", kept: [[1, 1]] },
};

function find(node: UiNode, role: string): UiNode | undefined {
	if (node.props().role === role) return node;
	for (const child of node.children()) {
		const found = find(child, role);
		if (found) return found;
	}
	return undefined;
}

describe("Spotlight notice", () => {
	it("activates its opener through the spotlight action when it has an original", () => {
		let opened = 0;
		const node = single(<SpotlightNotice toolCallId="c1" spotlight={SHAPED} onOpen={() => opened++} />);
		expect(node.props().actions).toEqual({ click: "spotlight" });
		node.handlers.onAction?.("spotlight", { type: "action", key: "", act: "spotlight", mods: [] });
		expect(opened).toBe(1);
	});

	it("has no action without an original or an opener", () => {
		const { original: _, ...held } = SHAPED;
		const bare = single(<SpotlightNotice toolCallId="c1" spotlight={{ ...held, holdout: true }} onOpen={() => {}} />);
		expect(bare.props().actions).toBeUndefined();
		const unhosted = single(<SpotlightNotice toolCallId="c1" spotlight={SHAPED} />);
		expect(unhosted.props().actions).toBeUndefined();
	});
});

describe("grouped Spotlight notice", () => {
	const { original: _, ...bare } = SHAPED;
	const GROUP: SpotlightGroupItem[] = [
		{ toolCallId: "c1", label: "a.ts", spotlight: SHAPED, reduced: "a reduced" },
		// Applied but cost more: counts as an applied file, saves nothing.
		{ toolCallId: "c2", label: "b.ts", spotlight: { ...SHAPED, savedTokens: -500 }, reduced: "b reduced" },
		// Held out: what it would save stays apart from the applied total.
		{ toolCallId: "c3", label: "c.ts", spotlight: { ...SHAPED, savedTokens: 3_000, holdout: true }, reduced: "c" },
		// Neither cut nor held back: no notice of its own, so none in the group.
		{ toolCallId: "c4", label: "d.ts", spotlight: { ...bare, savedTokens: 9_000 }, reduced: "d" },
	];

	it("sums applied savings apart from held-back ones and hands every file with an original to the chooser", () => {
		expect(GROUP.reduce((total, item) => total + appliedSpotlightSavings(item.spotlight), 0)).toBe(40_000);
		const chosen: string[][] = [];
		let opened = 0;
		const node = single(
			<GroupedSpotlightNotice
				items={GROUP}
				onOpen={() => opened++}
				onChoose={items => chosen.push(items.map(item => item.toolCallId))}
			/>,
		);
		const { spans } = node.props() as { spans: readonly { t: string }[] };
		const text = spans.map(span => span.t).join("");
		expect(text).toContain(`spotlight: saved ${formatNumber(40_000)} toks in 2 files`);
		expect(text).toContain(`1 file held back · would save ${formatNumber(3_000)} toks`);
		node.handlers.onAction?.("spotlight", { type: "action", key: "", act: "spotlight", mods: [] });
		expect(chosen).toEqual([["c1", "c2", "c3"]]);
		expect(opened).toBe(0);
	});

	it("opens the only file with an original directly", () => {
		const opened: string[] = [];
		const node = single(
			<GroupedSpotlightNotice
				items={[GROUP[0], { ...GROUP[2], spotlight: { ...bare, holdout: true } }]}
				onOpen={(_spotlight, reduced) => opened.push(reduced)}
				onChoose={() => opened.push("chooser")}
			/>,
		);
		node.handlers.onAction?.("spotlight", { type: "action", key: "", act: "spotlight", mods: [] });
		expect(opened).toEqual(["a reduced"]);
	});

	it("opens the second file's own trace and reduced text from the picker, reopening on the last viewed", () => {
		const files = GROUP.slice(0, 3);
		const picked: SpotlightGroupItem[] = [];
		const picker = (selected?: string) =>
			single(
				<SpotlightPicker
					items={files}
					selected={selected}
					onPick={item => picked.push(item)}
					onCancel={() => {}}
				/>,
			).children()[0]!;
		picker().handlers.onActivate?.("c2", { type: "activate", key: "", item: "c2" } as never);
		expect(picked[0]?.spotlight).toBe(files[1].spotlight);
		expect(picked[0]?.reduced).toBe("b reduced");
		picker("c3").handlers.onAction?.("confirm", { type: "action", key: "", act: "confirm", mods: [] });
		expect(picked[1]?.toolCallId).toBe("c3");
	});
});

describe("transcript Spotlight notices", () => {
	it("mounts a shaped result's notice after its card, drawing no terminal rows", () => {
		const ctx = createInteractiveModeContext();
		const pending = ctx.presentToolCall({
			name: "bash",
			args: { command: "ls" },
			tool: undefined,
			id: "c1",
			cwd: "/",
		});
		pending.updateResult({ content: [{ type: "text", text: "a\nb" }], details: {} }, false, "c1");
		expect(find(pending.block.node, "omp.tool.spotlight")).toBeUndefined();
		const plain = renderTranscript(ctx);

		pending.updateResult({ content: [{ type: "text", text: "a\nb" }], details: { spotlight: SHAPED } }, false, "c1");
		expect(find(pending.block.node, "omp.tool.spotlight")).toBeDefined();
		expect(renderTranscript(ctx)).toEqual(plain);
	});
});
