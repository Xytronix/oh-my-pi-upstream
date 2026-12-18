import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import "../src/ui/styles/messages";
import { printRows } from "../src/ui/print-rows";
import { WorkerRetryNotice } from "../src/ui/transcript/messages/notices";

const REMOTE =
	"SeqAudit · sub_31 · mac-mini · @task: rate limited. Next attempt 2026-12-15T10:00:00.000Z. Wait, extend or cancel the job.";
const LOCAL =
	"PlanCheck · PlanCheck · @review: retrying. Next attempt 2026-12-15T10:01:00.000Z. Wait, change the worker model or cancel.";

function view(content: string, expanded = false) {
	return () => WorkerRetryNotice({ message: { customType: "worker-retry", content }, expanded });
}

/** The props of the card `WorkerRetryNotice` resolves to (what the native host receives). */
function cardProps(content: string, expanded = false): Record<string, unknown> {
	return createRoot(dispose => {
		try {
			const card = resolveChildren(view(content, expanded))().find(node => node.kind === "card");
			return { ...card?.props() };
		} finally {
			dispose();
		}
	});
}

function stripped(content: string, expanded = false, width = 72): string {
	return printRows(view(content, expanded), width)
		.map(row => Bun.stripANSI(row))
		.join("\n");
}

describe("WorkerRetryNotice", () => {
	it("paints an opaque box in the transcript column, one line per waiting worker", () => {
		const rows = printRows(view(`${REMOTE}\n${LOCAL}`), 72);
		const text = rows.map(row => Bun.stripANSI(row)).join("\n");
		expect(text).toContain("2 worker updates");
		for (const token of ["SeqAudit", "mac-mini", "rate limited", "Wait, extend or cancel the job."])
			expect(text).toContain(token);
		for (const token of ["PlanCheck", "@review", "retrying", "Wait, change the worker model or cancel."])
			expect(text).toContain(token);
		// The box fills every painted row to the column width: a transcript card, not a full-window surface.
		for (const row of rows.filter(row => Bun.stripANSI(row) !== "")) expect(visibleWidth(row)).toBe(72);
		// The inverse fill keeps the box opaque and readable over the transcript.
		expect(rows.join("")).toContain("\x1b[7m");
	});

	it("describes a warning-toned card to the native host", () => {
		const props = cardProps(`${REMOTE}\n${LOCAL}`);
		expect(props.role).toBe("omp.notice.worker-retry");
		expect(props.tone).toBe("warning");
		expect(props.head).toEqual([{ t: "2 worker updates", s: "strong" }]);
	});

	it("folds past the preview, listing every worker once open", () => {
		const many = Array.from(
			{ length: 6 },
			(_, index) => `W${index} · sub_${index} · host-${index} · @task: rate limited.`,
		).join("\n");
		const folded = stripped(many);
		expect(folded).toContain("6 worker updates");
		expect(folded).toContain("… +2 more");
		expect(folded).not.toContain("host-4");
		const open = stripped(many, true);
		expect(open).toContain("host-4");
		expect(open).toContain("host-5");
	});

	it("stays a collapsible card on the native path when the list overflows", () => {
		const many = Array.from({ length: 5 }, (_, index) => `W${index} retrying.`).join("\n");
		const props = cardProps(many);
		expect(props.collapsible).toBe(true);
		expect(props.collapsed).toBe(true);
		expect(props.preview).toEqual({ lines: 4 });
	});
});
