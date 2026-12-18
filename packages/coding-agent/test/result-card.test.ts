import { describe, expect, it } from "bun:test";
import { createRoot, resolveChildren } from "@oh-my-pi/pi-tui";
import { corpusEnvironment, describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import "../src/ui/styles/messages";
import { printRows } from "../src/ui/print-rows";
import {
	type AsyncResultDetails,
	asyncResultNeedsAttention,
	asyncResultRows,
} from "../src/ui/transcript/messages/async-cards";
import {
	SupervisorResult,
	type SupervisorResultProps as Props,
	supervisorResultNeedsAttention,
} from "../src/ui/transcript/messages/result-card";

const REVIEW = {
	verdict: "clean",
	reviewed_head: "01cdc8ed8d33cfc71afd3930fa3aae9a9764d410",
	checklist: { soundness: "I traced every role-driven switch.", tests: "Covered." },
	findings: [{ id: "R2-N1", severity: "nit" }],
	summary: "The fast-mode layering is sound. Nothing blocks the merge.",
};

function message(content: string, details: Record<string, unknown>): Props["message"] {
	return {
		role: "custom",
		customType: "supervisor-result",
		content,
		display: true,
		timestamp: 0,
		details,
	} as Props["message"];
}

function rows(props: Props): string {
	return Bun.stripANSI(printRows(() => SupervisorResult(props), 160).join("\n"));
}

interface NativeCard {
	readonly k: string;
	readonly p: Record<string, unknown>;
	readonly c: { readonly k: string; readonly p: { readonly text: string } }[];
}

/** The native (Tern) card the result describes to. */
function nativeCard(props: Props): NativeCard {
	const env = corpusEnvironment("dark");
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(() => SupervisorResult(props))();
			return describeTree(node!, env, 100) as NativeCard;
		} finally {
			dispose();
		}
	});
}

const done = {
	status: "done",
	exitCode: 0,
	truncated: false,
	name: "Review11",
	machine: "worker1",
	durationMs: 252_000,
};

describe("supervisor-result card", () => {
	it("summarizes a structured report and folds its pretty-printed JSON", () => {
		const props = { message: message(JSON.stringify(REVIEW), done), expanded: false };
		const collapsed = rows(props);
		expect(collapsed).toContain("Review11 done");
		expect(collapsed).toContain("worker1");
		expect(collapsed).not.toContain("exit 0");
		expect(collapsed).toContain("verdict: clean");
		expect(collapsed).toContain("findings: 1");
		expect(collapsed).toContain("The fast-mode layering is sound.");
		expect(collapsed).not.toContain('"verdict"');
		expect(collapsed).not.toContain("I traced every role-driven switch.");

		const expanded = rows({ ...props, expanded: true });
		expect(expanded).toContain('"verdict": "clean"');
		expect(expanded).toContain('"soundness": "I traced every role-driven switch."');

		const card = nativeCard(props);
		expect(card.k).toBe("card");
		expect(card.p).toMatchObject({
			head: [{ t: "Review11" }, { t: " done" }],
			collapsible: true,
			collapsed: true,
			preview: { lines: 2 },
		});
		expect(card.p.meta).toContain("worker1");
		expect(card.c[0]!.p.text.split("\n")[0]).toContain("verdict: clean");
		expect(card.c[0]!.p.text).toContain('"verdict": "clean"');
	});

	it("leads a text report with its first line that is no heading and folds the whole report as Markdown", () => {
		const report = [
			"## Result",
			"",
			"All gates passed.",
			"",
			...Array.from({ length: 8 }, (_, i) => `- step ${i + 1}`),
		].join("\n");
		const props = { message: message(report, done), expanded: false };
		const collapsed = rows(props);
		expect(collapsed).toContain("All gates passed.");
		expect(collapsed).not.toContain("Result");
		expect(collapsed).not.toContain("step 1");
		const expanded = rows({ ...props, expanded: true });
		expect(expanded).toContain("Result");
		expect(expanded).toContain("step 8");
		const card = nativeCard(props);
		expect(card.p).toMatchObject({ collapsible: true, collapsed: true, preview: { lines: 2 } });
		expect(card.c[0]!.p.text.split("\n")[0]).toBe("All gates passed.");
	});

	it("marks a failed job with its exit code and error status", () => {
		const props = {
			message: message("Build failed: tsc reported 3 errors", { ...done, status: "error", exitCode: 2 }),
			expanded: false,
		};
		const collapsed = rows(props);
		expect(collapsed).toContain("Review11 failed");
		expect(collapsed).toContain("exit 2");
		expect(collapsed).toContain("Build failed: tsc reported 3 errors");
		const card = nativeCard(props);
		expect(card.p).toMatchObject({ variant: "bare", tone: "error", head: [{ t: "Review11" }, { t: " failed" }] });
		expect(card.p.meta).toContain("exit 2");
		// A one-line report has nothing to fold.
		expect(card.p.collapsible).toBe(false);
	});

	it("keeps failed and non-zero results out of terminal history summaries", () => {
		for (const details of [
			{ ...done, status: "error", exitCode: 2 },
			{ ...done, exitCode: 2 },
		]) {
			expect(supervisorResultNeedsAttention(details)).toBe(true);
		}
		expect(supervisorResultNeedsAttention(done)).toBe(false);
	});

	it("never repeats a report's opening paragraph, folded or open", () => {
		const report = ["All gates passed.", "", "- step 1", "- step 2"].join("\n");
		const props = { message: message(report, done), expanded: false };
		expect(nativeCard(props).c[0]!.p.text).toBe(report);
		expect(rows(props).split("All gates passed.").length).toBe(2);
		const opened = { message: message(JSON.stringify(REVIEW), done), expanded: true };
		// Open, a structured report shows its JSON alone, no summary line above it.
		expect(nativeCard(opened).c[0]!.p.text.startsWith("```json")).toBe(true);
	});

	it("flags async deliveries whose jobs did not complete cleanly", () => {
		const job = { jobId: "bg_1", type: "bash" as const, status: "completed" as const, durationMs: 10 };
		expect(asyncResultNeedsAttention({ jobs: [job] })).toBe(false);
		expect(asyncResultNeedsAttention({ jobs: [job, { ...job, jobId: "bg_2", status: "failed" }] })).toBe(true);
		expect(asyncResultNeedsAttention({ jobs: [{ ...job, status: "timed_out" }] })).toBe(true);
		expect(asyncResultNeedsAttention({ jobs: [{ ...job, captureError: "pipe closed" }] })).toBe(true);
	});

	it("lists a wave of three structured results as one block with a summary per member", () => {
		const verdicts = ["clean", "blocking", "clean"];
		const details: AsyncResultDetails = {
			jobs: verdicts.map((verdict, i) => ({
				jobId: `sub_${i}`,
				type: "task",
				status: "completed",
				durationMs: 1000,
				summary: JSON.stringify({ ...REVIEW, verdict }),
				execution: { backend: "supervisor", jobId: `sub_${i}`, name: `Review${i}`, machine: "worker1" },
			})),
		};
		const text = asyncResultRows(details)
			.map(row => row.parts.flatMap(part => (part ? [part.text] : [])).join(" "))
			.join("\n");
		for (const [i, verdict] of verdicts.entries()) {
			expect(text).toContain(`Review${i}`);
			expect(text).toContain(`verdict: ${verdict} · reviewed_head: 01cdc8ed8d33cfc71afd3930fa3aae9a9764d410`);
		}
		expect(text).not.toContain('{"verdict"');
	});
});
