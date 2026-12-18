/**
 * Search within the live session's transcript: the rows the transcript draws
 * (prompts, replies, thinking, tool calls with their arguments and results),
 * as plain text, searched case-insensitively for a substring.
 *
 * The rows come from a replica of the viewed branch drawn with tool output and
 * thinking expanded (see `InteractiveMode.showTranscriptSearch`), so blocks in
 * terminal scrollback and folded cards are searched too. A reply still
 * streaming is not in the branch yet.
 */
import { signal } from "@oh-my-pi/pi-tui";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { ViewerFrameModel } from "../../ui/apps/viewer-frame";
import { formatKeyHint, formatKeyHints } from "../../ui/keys/hints";

/** One occurrence of the query: its row and UTF-16 column range in the row's plain text. */
export interface SearchMatch {
	readonly row: number;
	readonly start: number;
	readonly end: number;
}

/** Every case-insensitive occurrence of `query` in `rows` (plain text), in reading order; none for an empty query. */
export function findMatches(rows: readonly string[], query: string): SearchMatch[] {
	const needle = query.toLowerCase();
	if (needle.length === 0) return [];
	const matches: SearchMatch[] = [];
	rows.forEach((text, row) => {
		const hay = text.toLowerCase();
		for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + needle.length))
			matches.push({ row, start: at, end: at + needle.length });
	});
	return matches;
}

/** The match index after `current` moving `step` (±1), wrapping around; -1 without matches. */
export function stepMatch(current: number, step: 1 | -1, count: number): number {
	if (count === 0) return -1;
	if (current < 0) return step === 1 ? 0 : count - 1;
	return (current + step + count) % count;
}

/** The first match at or below `row` (the nearest above when none is): where a changed query lands. */
export function matchNear(matches: readonly SearchMatch[], row: number): number {
	if (matches.length === 0) return -1;
	const at = matches.findIndex(match => match.row >= row);
	return at === -1 ? matches.length - 1 : at;
}

/** Options of a {@link TranscriptSearchModel}. */
export interface TranscriptSearchOptions {
	/** The transcript's rows at `width` (styled; painted once per width). */
	readonly rows: (width: number) => readonly string[];
	/** Screen rows the search fills. */
	readonly height: () => number;
	onClose(): void;
}

/** A searched width's rows: styled for drawing, plain for matching. */
interface Painted {
	readonly width: number;
	readonly styled: readonly string[];
	readonly plain: readonly string[];
}

/** The transcript search screen: the query, its matches and the transcript scrolled to the current one. */
export class TranscriptSearchModel {
	readonly frame: ViewerFrameModel;
	readonly #options: TranscriptSearchOptions;
	readonly #version = signal(0);
	#query = "";
	#current = -1;
	#painted: Painted | undefined;
	#matches: SearchMatch[] = [];
	#matchesFor: { readonly query: string; readonly plain: readonly string[] } | undefined;

	constructor(options: TranscriptSearchOptions) {
		this.#options = options;
		this.frame = new ViewerFrameModel({
			title: "Search transcript",
			height: options.height,
			headerRows: 1,
			footerRows: 1,
			minimumBodyRows: 3,
			// Opens at the latest rows, like the transcript itself.
			followTail: true,
			content: context => this.#content(context.contentWidth),
		});
	}

	get query(): string {
		this.#version();
		return this.#query;
	}

	/** The current match's position among the matches (1-based) and their count, at the last painted width. */
	position(): { readonly index: number; readonly count: number } {
		this.#version();
		return { index: this.#current + 1, count: this.#matches.length };
	}

	/**
	 * A key: printable text edits the query, Backspace deletes, Ctrl+U clears; Enter/↓ go to the
	 * next match, Shift+Enter/↑ the previous; PgUp/PgDn/Home/End scroll; Esc closes.
	 */
	key(id: string, text: string | undefined): boolean {
		switch (id) {
			case "escape":
				this.#options.onClose();
				return true;
			case "enter":
			case "down":
				this.#step(1);
				return true;
			case "shift+enter":
			case "up":
				this.#step(-1);
				return true;
			case "pageUp":
				this.frame.scroll(-this.frame.bodyHeight());
				return true;
			case "pageDown":
				this.frame.scroll(this.frame.bodyHeight());
				return true;
			case "home":
				this.frame.setScrollOffset(0);
				return true;
			case "end":
				this.frame.setFollowTail(true);
				return true;
			case "backspace":
				this.#setQuery(
					[...new Intl.Segmenter().segment(this.#query)]
						.slice(0, -1)
						.map(s => s.segment)
						.join(""),
				);
				return true;
			case "ctrl+u":
				this.#setQuery("");
				return true;
		}
		if (text !== undefined && text.length > 0 && !/[\x00-\x1f\x7f]/.test(text)) {
			this.#setQuery(this.#query + text);
			return true;
		}
		// Every other key stays with the search while it is open.
		return true;
	}

	#setQuery(query: string): void {
		if (query === this.#query) return;
		this.#query = query;
		this.#version.update(n => n + 1);
	}

	#step(step: 1 | -1): void {
		this.#current = stepMatch(this.#current, step, this.#matches.length);
		this.#version.update(n => n + 1);
	}

	#paint(width: number): Painted {
		if (this.#painted?.width === width) return this.#painted;
		const styled = this.#options.rows(width);
		this.#painted = { width, styled, plain: styled.map(row => stripEscapes(row)) };
		return this.#painted;
	}

	#content(width: number) {
		this.#version();
		const theme = currentTheme();
		const painted = this.#paint(width);
		const query = this.#query;
		if (this.#matchesFor?.query !== query || this.#matchesFor.plain !== painted.plain) {
			this.#matches = findMatches(painted.plain, query);
			this.#matchesFor = { query, plain: painted.plain };
			// A changed query (or width) lands on the first match from the top of the window shown.
			this.#current = matchNear(this.#matches, this.frame.top);
		}
		const matches = this.#matches;
		const current = matches[this.#current];
		const byRow = new Map<number, SearchMatch[]>();
		for (const match of matches) {
			const list = byRow.get(match.row);
			if (list) list.push(match);
			else byRow.set(match.row, [match]);
		}
		const lines = painted.styled.map((row, index) => {
			const hits = byRow.get(index);
			if (!hits) return row;
			// A row with a match draws as plain text with every occurrence marked, the current one in accent.
			const plain = painted.plain[index]!;
			let out = "";
			let at = 0;
			for (const hit of hits) {
				out += plain.slice(at, hit.start);
				const text = plain.slice(hit.start, hit.end);
				out += hit === current ? theme.style("accent inverse", text) : theme.style("inverse", text);
				at = hit.end;
			}
			return out + plain.slice(at);
		});
		const caret = theme.style("inverse", " ");
		const field =
			query.length === 0 ? `${caret}${theme.fg("muted", "type to search")}` : theme.fg("accent", `${query}${caret}`);
		const count =
			query.length === 0
				? ""
				: matches.length === 0
					? theme.fg("warning", "no matches")
					: theme.fg("muted", `${this.#current + 1}/${matches.length}`);
		const header = `${theme.fg("muted", "search")} ${field}${count ? `  ${count}` : ""}`;
		const footer = theme.fg(
			"dim",
			[
				`${formatKeyHints(["enter", "down"])} next`,
				`${formatKeyHints(["shift+enter", "up"])} previous`,
				`${formatKeyHints(["pageUp", "pageDown"])} scroll`,
				`${formatKeyHint("escape")} close`,
			].join(" · "),
		);
		return {
			header: [header],
			body: current
				? {
						lines,
						anchor: { id: `${query}:${this.#current}`, start: current.row, end: current.row + 1, margin: 3 },
					}
				: { lines },
			footer: [footer],
		};
	}
}
