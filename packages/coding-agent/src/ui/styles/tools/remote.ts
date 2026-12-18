/**
 * `remote`: the Supervisor `remote` tool (see `src/ui/tools/remote.tsx`).
 *
 * A spawn (a body holding an `agent` node) is a rounded frame tinted by
 * outcome: `⇶ Remote: <name>` in the top edge, the agent row, then its dim
 * facts and any error. Every other op is a status row `⇶ Remote: <op> <job>`
 * over the compact summary lines, without margins.
 */
import type { UiNode } from "@oh-my-pi/pi-tui";
import type { Block, PaintContext } from "@oh-my-pi/pi-tui/term/paint";
import { wrap } from "@oh-my-pi/pi-tui/text/width";
import { nodeText, plainText } from "./agent-common";
import { frameInner, frameRows, isActive, outcomeBg, statusLine } from "./frame";
import { defineToolLook, toolProps } from "./look";

/** The rows of the body's nodes at `width`: text nodes wrapped, anything else painted. */
function bodyRows(cx: PaintContext, children: readonly UiNode[], width: number): string[] {
	const rows: string[] = [];
	for (const child of children) {
		if (child.kind === "text") {
			for (const line of nodeText(cx.theme, child).split("\n")) rows.push(...wrap(line, Math.max(1, width)));
			continue;
		}
		rows.push(...cx.paint(child, width).rows);
	}
	return rows;
}

function paintRemote(node: UiNode, cx: PaintContext): Block {
	const props = toolProps(node);
	const { theme, width } = cx;
	const failed = props.tone === "error" || props.status === "error";
	const head = statusLine(theme, {
		glyph: theme.fg(failed ? "error" : "accent", theme.symbols.symbol("tool.task")),
		title: "Remote",
		description: plainText(props.target) || undefined,
	});
	const children = node.children();
	if (!children.some(child => child.kind === "agent")) {
		return { rows: [...wrap(head, Math.max(1, width)), ...bodyRows(cx, children, width)] };
	}
	const outcome = failed ? "error" : isActive(props) ? "pending" : "success";
	return {
		rows: frameRows(theme, width, {
			head,
			sections: [{ lines: bodyRows(cx, children, frameInner(width)) }],
			border: failed ? "error" : "borderMuted",
			bg: outcomeBg(outcome),
		}),
	};
}

defineToolLook("remote", { paint: paintRemote, animated: true });
