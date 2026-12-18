import { beforeAll, describe, expect, it } from "bun:test";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import {
	findMatches,
	matchNear,
	stepMatch,
	TranscriptSearchModel,
} from "../../../src/modes/interactive/transcript-search";
import { initTheme } from "../../../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

describe("findMatches", () => {
	it("finds every case-insensitive occurrence in reading order", () => {
		expect(findMatches(["Foo foo", "bar", "xFOOx"], "foo")).toEqual([
			{ row: 0, start: 0, end: 3 },
			{ row: 0, start: 4, end: 7 },
			{ row: 2, start: 1, end: 4 },
		]);
	});

	it("does not overlap occurrences and finds nothing for an empty query", () => {
		expect(findMatches(["aaaa"], "aa")).toHaveLength(2);
		expect(findMatches(["abc"], "")).toEqual([]);
	});

	it("treats regex characters literally", () => {
		expect(findMatches(["a.b", "axb"], ".")).toEqual([{ row: 0, start: 1, end: 2 }]);
	});
});

describe("match navigation", () => {
	it("wraps both ways and starts from either end", () => {
		expect(stepMatch(2, 1, 3)).toBe(0);
		expect(stepMatch(0, -1, 3)).toBe(2);
		expect(stepMatch(-1, 1, 3)).toBe(0);
		expect(stepMatch(-1, -1, 3)).toBe(2);
		expect(stepMatch(0, 1, 0)).toBe(-1);
	});

	it("lands on the first match at or below a row, else the last", () => {
		const matches = findMatches(["x", "", "x", "", "x"], "x");
		expect(matchNear(matches, 1)).toBe(1);
		expect(matchNear(matches, 9)).toBe(2);
		expect(matchNear([], 0)).toBe(-1);
	});
});

describe("TranscriptSearchModel", () => {
	const ROWS = Array.from({ length: 60 }, (_, i) => (i % 20 === 7 ? `row ${i} needle here` : `row ${i}`));

	function model() {
		let closed = 0;
		const search = new TranscriptSearchModel({ rows: () => ROWS, height: () => 20, onClose: () => closed++ });
		const type = (text: string) => {
			for (const ch of text) search.key(ch, ch);
		};
		const frame = () => search.frame.layout(80);
		return { search, type, frame, closed: () => closed };
	}

	it("counts matches, steps between them and scrolls the current one into view", () => {
		const { search, type, frame } = model();
		frame();
		type("NEEDLE");
		let layout = frame();
		expect(search.position().count).toBe(3);
		const at = () => layout.body.slice(layout.top, layout.top + layout.bodyHeight).map(stripEscapes);
		const current = () => search.position().index;
		const first = current();
		expect(at().some(row => row.includes(`row ${7 + 20 * (first - 1)} needle`))).toBe(true);

		search.key("enter", undefined);
		layout = frame();
		expect(current()).toBe((first % 3) + 1);
		expect(at().some(row => row.includes(`row ${7 + 20 * (current() - 1)} needle`))).toBe(true);

		search.key("up", undefined);
		frame();
		expect(current()).toBe(first);
	});

	it("reports no matches, edits the query and closes on Esc", () => {
		const { search, type, frame, closed } = model();
		type("zzz");
		frame();
		expect(search.position()).toEqual({ index: 0, count: 0 });
		for (let i = 0; i < 3; i++) search.key("backspace", undefined);
		type("row 5");
		frame();
		expect(search.query).toBe("row 5");
		expect(search.position().count).toBe(11);
		search.key("escape", undefined);
		expect(closed()).toBe(1);
	});
});
