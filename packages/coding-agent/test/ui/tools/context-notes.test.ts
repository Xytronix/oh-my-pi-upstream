import { describe, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { ToolView, ToolViewState } from "../../../src/ui/tools/contract";
import { contextNotesPresenter } from "../../../src/ui/tools/context-notes";
import { conciseActivityLine, ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const NOTE = "Goal: ship the fold.\nSECRET_NOTE_LINE stays private.";
const env = staticEnvironment(loadThemeSync("dark"));

function notesCall(args: unknown): ToolCall {
	const call = new ToolCall({ id: "notes-1", name: "context_notes", args });
	call.setArgsComplete();
	call.setExecutionStarted();
	return call;
}

function text(call: ToolCall): string {
	return plainToolRows(call, env).join("\n");
}

function labelText(view: ToolView | undefined): string {
	const label = view?.label;
	return typeof label === "string" ? label : ((label ?? []) as readonly TspSpan[]).map(span => span.t).join("");
}

const settled: ToolViewState = { expanded: false, isPartial: false, argsComplete: true, executionStarted: true };

describe("context_notes presenter", () => {
	test("a read hides the notebook at rest and discloses it once when expanded", () => {
		const call = notesCall({ i: "Reading notes: resume" });
		call.updateResult({ content: [{ type: "text", text: NOTE }], details: { entryId: "e1", text: NOTE } }, false);
		const collapsed = text(call);
		expect(collapsed).toContain("Context notes read · 2 lines");
		expect(collapsed).not.toContain("SECRET_NOTE_LINE");
		expect(collapsed).not.toContain("e1");

		call.setExpanded(true);
		const expanded = text(call);
		expect(expanded.split("SECRET_NOTE_LINE").length - 1).toBe(1);
		expect(expanded).toContain("Goal: ship the fold.");
		expect(expanded).not.toContain("Args");

		call.setExpanded(false);
		call.toggle(false);
		expect(text(call)).toContain("SECRET_NOTE_LINE");
	});

	test("a save never shows the args text collapsed, running or done, and discloses it once", () => {
		const call = new ToolCall({ id: "notes-2", name: "context_notes", presenter: contextNotesPresenter, args: {} });
		call.updateArgs({ text: "Goal: ship" });
		expect(text(call)).not.toContain("Goal: ship");
		call.updateArgs({ text: NOTE });
		call.setExecutionStarted();
		const running = text(call);
		expect(running).toContain("Context notes save");
		expect(running).not.toContain("SECRET_NOTE_LINE");

		const saved = { content: [{ type: "text", text: "Context notes saved." }] };
		const bytes = Buffer.byteLength(NOTE, "utf8");
		call.updateResult({ ...saved, details: { entryId: "e2", text: NOTE, bytes } }, false);
		const done = text(call);
		expect(done).toContain("Context notes saved ·");
		expect(done).not.toContain("SECRET_NOTE_LINE");

		call.setExpanded(true);
		const expanded = text(call);
		expect(expanded.split("SECRET_NOTE_LINE").length - 1).toBe(1);
		expect(expanded).not.toContain("Args");
	});

	test("the native view folds the notebook body to nothing", () => {
		const view = contextNotesPresenter.result!(
			{ content: [{ type: "text", text: NOTE }], details: { text: NOTE } },
			settled,
			{},
		);
		expect(view?.preview).toEqual({ lines: 0 });
		expect(view?.body).toBeDefined();
		expect(labelText(view)).toBe("Context notes read · 2 lines");
		const saving = contextNotesPresenter.call!({ text: NOTE }, { ...settled, isPartial: true });
		expect(labelText(saving)).toBe("Context notes save");
		expect(saving?.preview).toEqual({ lines: 0 });
	});

	test("an empty notebook and a clear say so without a body", () => {
		const read = notesCall({});
		read.updateResult(
			{
				content: [{ type: "text", text: "No context notes are stored for this session branch." }],
				details: { text: "" },
			},
			false,
		);
		expect(text(read)).toContain("Context notes no notes");
		expect(text(read)).not.toContain("Expand");

		const clear = notesCall({ text: "" });
		expect(text(clear)).toContain("Context notes clear");
		const saved = { content: [{ type: "text", text: "Context notes saved." }] };
		clear.updateResult({ ...saved, details: { text: "", bytes: 0 } }, false);
		expect(text(clear)).toContain("Context notes cleared");
	});

	test("errors show the failing operation and the tool's message, not the note", () => {
		const call = notesCall({ text: NOTE });
		const message = "Experimental context notes were not saved because the session branch changed.";
		call.updateResult({ content: [{ type: "text", text: message }], isError: true }, false);
		const rows = text(call);
		expect(rows).toContain("Context notes save failed");
		expect(rows).toContain("session branch changed");
		expect(rows).not.toContain("SECRET_NOTE_LINE");
	});

	test("an interrupted save keeps its note hidden", () => {
		const call = notesCall({ text: NOTE });
		call.seal();
		const rows = text(call);
		expect(rows).toContain("Context notes save interrupted");
		expect(rows).not.toContain("SECRET_NOTE_LINE");
	});

	test("a save skipped by steering never prints its arguments on the generic card", () => {
		const call = notesCall({ text: NOTE });
		call.updateResult(
			{
				content: [{ type: "text", text: "Skipped for steering" }],
				details: { source: "interrupt_skipped" },
			},
			false,
		);
		expect(text(call)).not.toContain("Goal: ship");
		call.setExpanded(true);
		expect(text(call)).toContain("Skipped for steering");
		expect(text(call)).not.toContain("SECRET_NOTE_LINE");
	});

	test("compact activity names the operation, not the text", () => {
		const line = conciseActivityLine({
			name: "context_notes",
			args: { text: NOTE },
			status: "success",
			timestamp: 1,
		});
		expect(line.summary).toContain("Save notes");
		expect(line.summary).not.toContain("Goal: ship");
		expect(contextNotesPresenter.activity!({ text: NOTE }, settled)).toEqual({
			label: "Context notes",
			detail: "save",
		});
	});
});
