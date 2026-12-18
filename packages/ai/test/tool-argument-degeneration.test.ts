/**
 * A model that falls into emitting the same junk fragment inside a tool call's
 * arguments streamed 650 KB before hitting its output-token limit; the
 * truncated call then landed as a real edit. Prose detectors never saw it: they
 * disarm at `toolcall_start` and require a letter in the repeated unit.
 */
import { describe, expect, it } from "bun:test";
import { ToolArgumentRepetitionDetector } from "@oh-my-pi/pi-ai/utils/thinking-loop";

function feed(detector: ToolArgumentRepetitionDetector, chunk: string, times: number): string | null {
	let detail: string | null = null;
	for (let index = 0; index < times && !detail; index++) detail = detector.push(chunk);
	return detail;
}

describe("tool argument degeneration", () => {
	it("trips on a repeated symbol fragment long before the output limit", () => {
		const detector = new ToolArgumentRepetitionDetector();
		const detail = feed(detector, '}""}]}', 40);
		expect(detail).toContain("tool arguments repeated");
	});

	it("trips on a repeated word fragment", () => {
		const detector = new ToolArgumentRepetitionDetector();
		expect(feed(detector, "Stop.Nope.", 40)).toContain("tool arguments repeated");
	});

	it("leaves an ordinary patch body alone", () => {
		const detector = new ToolArgumentRepetitionDetector();
		const patch = [
			'{"input":"*** Begin Patch\\n[src/app.ts#A1B2]\\nPUT 10.=12:\\n',
			"+\tconst rows = items.map(item => item.id);\\n",
			"+\tconst total = rows.length;\\n",
			"+\treturn { rows, total };\\n",
			'*** End Patch"}',
		].join("");
		let detail: string | null = null;
		for (const chunk of patch.match(/.{1,16}/gu) ?? []) detail = detail ?? detector.push(chunk);
		expect(detail).toBeNull();
	});

	it("leaves indentation, rules and table borders alone", () => {
		for (const filler of ["    ", "----", "| - ", "\t\t", "...."]) {
			const detector = new ToolArgumentRepetitionDetector();
			expect(feed(detector, filler, 80)).toBeNull();
		}
	});

	it("does not carry a cycle across tool calls", () => {
		const detector = new ToolArgumentRepetitionDetector();
		feed(detector, '}""}]}', 10);
		detector.reset();
		expect(detector.push('}""}]}')).toBeNull();
	});
});
