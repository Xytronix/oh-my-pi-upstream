/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { type JSXNode, signal, type UiNode } from "@oh-my-pi/pi-tui";
import type { FramePlan, TerminalCapabilities, TerminalDriver } from "@oh-my-pi/pi-tui/driver/contract";
import { createSurface, settle } from "@oh-my-pi/pi-tui/surface";
import { TermBackend } from "@oh-my-pi/pi-tui/term/backend";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { PLAIN_THEME } from "@oh-my-pi/pi-tui/theme/plain";

const CAPABILITIES: TerminalCapabilities = {
	truecolor: true,
	colors: 16_777_216,
	synchronizedOutput: true,
	hyperlinks: false,
	images: null,
	kittyKeyboard: false,
	bracketedPaste: true,
	background: null,
	dark: true,
	cell: null,
	cellAspect: null,
	multiplexer: null,
	textSizing: false,
	tsp: false,
	emoji: { vs16Wide: false, bareFits: false },
	styledUnderlines: false,
	glyphs: false,
	italics: true,
};

/** Records frames; acknowledges every history batch; history is the concatenation of acknowledged batches. */
class FakeDriver implements TerminalDriver {
	columns = 20;
	rows = 6;
	capabilities = CAPABILITIES;
	readonly frames: FramePlan[] = [];
	history: string[] = [];
	#replay = new Set<() => void>();

	async start(): Promise<void> {}
	async stop(): Promise<void> {}
	present(frame: FramePlan): number | undefined {
		this.frames.push(frame);
		if (!frame.history) return undefined;
		if (frame.history.kind === "replay") this.history = [];
		this.history.push(...frame.history.rows.map(row => stripEscapes(row).trimEnd()));
		return frame.history.id;
	}
	writeRaw(): void {}
	onInput(): () => void {
		return () => {};
	}
	onResize(): () => void {
		return () => {};
	}
	onCapabilities(): () => void {
		return () => {};
	}
	onReplay(listener: () => void): () => void {
		this.#replay.add(listener);
		return () => this.#replay.delete(listener);
	}
	replay(): void {
		for (const listener of this.#replay) listener();
	}
	resetDisplay(): void {}
	setTitle(): void {}
	get viewport(): string[] {
		return this.frames.at(-1)!.viewport.map(row => stripEscapes(row).trimEnd());
	}
	get replayed(): boolean {
		return this.frames.some(frame => frame.history?.kind === "replay");
	}
}

const lines = (prefix: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${prefix}${i}`);

/** A backend over a main region that shows one of `views` (each a list of nodes built once, as a rebuild builds them). */
function setupViews(build: () => Record<string, JSXNode[]>, initial: string) {
	const driver = new FakeDriver();
	const shown = signal(initial);
	let views: Record<string, UiNode[]> = {};
	const surface = createSurface(() => {
		views = build() as Record<string, UiNode[]>;
		return { main: () => views[shown()]! };
	});
	const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
	backend.start();
	/** Hand the main region from the view shown to `next`, as a focus switch commits a rebuilt transcript. */
	const show = (from: string | undefined, to: string | undefined, next: string): void => {
		backend.handoff(from, to);
		shown.set(next);
		backend.renderNow();
	};
	return { driver, surface, backend, views, show };
}

describe("TermBackend view handoff", () => {
	it("keeps history across a focus switch and never writes a view's retired blocks twice", () => {
		const { driver, surface, backend, views, show } = setupViews(
			() => ({
				main: [<rows key="a" lines={lines("a", 5)} />, <rows key="b" lines={lines("b", 6)} />],
				worker: [<rows key="w" lines={lines("w", 3)} />, <rows key="x" lines={lines("x", 6)} />],
				// The main view rebuilt from its session: new nodes painting the same rows.
				rebuilt: [
					<rows key="a2" lines={lines("a", 5)} />,
					<rows key="b2" lines={lines("b", 6)} />,
					<rows key="c2" lines={lines("c", 6)} />,
				],
			}),
			"main",
		);
		try {
			settle(views.main![0]!);
			backend.renderNow();
			expect(driver.history).toEqual(lines("a", 5));

			// Into the worker: main's rows stay in history; the worker's retire after them.
			settle(views.worker![0]!);
			show(undefined, "worker", "worker");
			expect(driver.history).toEqual([...lines("a", 5), ...lines("w", 3)]);
			expect(driver.viewport).toEqual(lines("x", 6));

			// Back to main: its rebuilt `a` is already in history and is not written again; `b`, which
			// never retired, retires now, after everything history holds.
			settle(views.rebuilt![0]!);
			settle(views.rebuilt![1]!);
			show("worker", undefined, "rebuilt");
			expect(driver.history).toEqual([...lines("a", 5), ...lines("w", 3), ...lines("b", 6)]);
			expect(driver.viewport).toEqual(lines("c", 6));
			expect(driver.replayed).toBe(false);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	it("keeps a block both views show (the welcome card) in history without writing it again", () => {
		const { driver, surface, backend, views, show } = setupViews(() => {
			const head = <rows key="head" lines={["welcome"]} />;
			return {
				main: [head, <rows key="a" lines={lines("a", 5)} />, <rows key="b" lines={lines("b", 6)} />],
				worker: [head, <rows key="w" lines={lines("w", 3)} />, <rows key="x" lines={lines("x", 6)} />],
			};
		}, "main");
		try {
			settle(views.main![0]!);
			settle(views.main![1]!);
			backend.renderNow();
			expect(driver.history).toEqual(["welcome", ...lines("a", 5)]);

			settle(views.worker![1]!);
			show(undefined, "worker", "worker");
			expect(driver.history).toEqual(["welcome", ...lines("a", 5), ...lines("w", 3)]);
			expect(backend.retired(views.worker![0]!)).toBe(true);
			expect(driver.replayed).toBe(false);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	it("writes a view's blocks again once a replay erased what it left in history", () => {
		const { driver, surface, backend, views, show } = setupViews(
			() => ({
				main: [<rows key="a" lines={lines("a", 5)} />, <rows key="b" lines={lines("b", 6)} />],
				worker: [<rows key="w" lines={lines("w", 3)} />, <rows key="x" lines={lines("x", 6)} />],
				rebuilt: [<rows key="a2" lines={lines("a", 5)} />, <rows key="b2" lines={lines("b", 6)} />],
			}),
			"main",
		);
		try {
			settle(views.main![0]!);
			backend.renderNow();
			settle(views.worker![0]!);
			show(undefined, "worker", "worker");

			// The display lost history: only the worker's ledger comes back.
			driver.replay();
			backend.renderNow();
			expect(driver.history).toEqual(lines("w", 3));

			settle(views.rebuilt![0]!);
			show("worker", undefined, "rebuilt");
			expect(driver.history).toEqual([...lines("w", 3), ...lines("a", 5)]);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	it("keeps the rows a rebuilt streaming answer already wrote", () => {
		const text = "one\n\ntwo\n\nthree\n\nfour";
		const { driver, surface, backend, show } = setupViews(
			() => ({
				main: [<md key="answer" text={text} stream />],
				worker: [],
				rebuilt: [<md key="answer2" text={text} stream />],
			}),
			"main",
		);
		driver.rows = 4;
		try {
			backend.renderNow();
			expect(driver.history).toEqual(["one", "", "two"]);

			show(undefined, "worker", "worker");
			show("worker", undefined, "rebuilt");
			expect(driver.history).toEqual(["one", "", "two"]);
			expect(driver.viewport).toEqual(["", "three", "", "four"]);
			expect(driver.replayed).toBe(false);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});
});

describe("TermBackend squeezed blocks", () => {
	const tint = (text: string): string => `\x1b[44m${text.padEnd(16)}\x1b[0m`;

	it("shows a one-row tinted bubble's text, not its background padding", () => {
		const driver = new FakeDriver();
		driver.rows = 2;
		const surface = createSurface(() => ({
			main: [
				<rows key="tool" lines={["tool running"]} />,
				<rows key="prompt" lines={[tint(""), tint(" Queued prompt"), tint("")]} />,
			],
		}));
		const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
		backend.start();
		try {
			backend.renderNow();
			expect(driver.viewport.map(row => row.trim())).toEqual(["tool running", "Queued prompt"]);
		} finally {
			backend.stop();
			surface.dispose();
		}
	});

	it("keeps the plain tail of a squeezed block whose rows are all colored blanks", () => {
		const driver = new FakeDriver();
		driver.rows = 2;
		const red = "\x1b[41m    \x1b[0m";
		const green = "\x1b[42m    \x1b[0m";
		const surface = createSurface(() => ({
			main: [<rows key="tool" lines={["tool running"]} />, <rows key="blanks" lines={[red, green]} />],
		}));
		const backend = new TermBackend({ surface, driver, theme: () => PLAIN_THEME, separator: () => 0 });
		backend.start();
		try {
			backend.renderNow();
			const viewport = driver.frames.at(-1)!.viewport;
			expect(stripEscapes(viewport[0]!).trimEnd()).toBe("tool running");
			expect(viewport[1]).toContain("\x1b[42m");
		} finally {
			backend.stop();
			surface.dispose();
		}
	});
});
