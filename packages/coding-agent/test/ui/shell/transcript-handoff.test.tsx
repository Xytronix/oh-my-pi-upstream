/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, it } from "bun:test";
import { Transcript, type TranscriptBlock } from "@oh-my-pi/pi-coding-agent/ui/shell/index";

/** A transcript whose blocks all have rows in scrollback, recording what it asks of the host. */
function setup() {
	const transcript = new Transcript();
	const calls: string[] = [];
	let shown: TranscriptBlock;
	transcript.attach({
		retired: () => true,
		contentInHistory: () => true,
		replayHistory: () => calls.push("replay"),
		handoff: (from, to) => {
			// The host reads the outgoing view's rows: its blocks must still be mounted.
			expect(shown.node.disposed).toBe(false);
			calls.push(`handoff ${from ?? "main"} -> ${to ?? "main"}`);
		},
		redescribe: () => {},
		renew: () => {},
	});
	shown = transcript.append(() => <text text="main" />);
	const rebuild = (text: string, options?: { history?: boolean }): void => {
		transcript.stage();
		const block = transcript.append(() => <text text={text} />);
		transcript.commit(options);
		shown = block;
	};
	return { transcript, calls, rebuild };
}

describe("Transcript view handoff", () => {
	it("hands scrollback to the next view instead of rebuilding it", () => {
		const { transcript, calls, rebuild } = setup();
		transcript.handoff("worker");
		rebuild("worker");
		transcript.handoff(undefined);
		rebuild("main again");
		expect(calls).toEqual(["handoff main -> worker", "handoff worker -> main"]);
	});

	it("rebuilds scrollback for a commit that is no handoff", () => {
		const { transcript, calls, rebuild } = setup();
		rebuild("rewound");
		expect(calls).toEqual(["replay"]);

		// Asked for once: the next rebuild is an ordinary one again.
		transcript.handoff("worker");
		rebuild("worker");
		rebuild("worker rewound");
		expect(calls).toEqual(["replay", "handoff main -> worker", "replay"]);
	});

	it("still rebuilds scrollback when the commit asks for history", () => {
		const { transcript, calls, rebuild } = setup();
		transcript.handoff("worker");
		rebuild("worker", { history: true });
		// The shown view changed all the same: the next handoff starts from it.
		transcript.handoff(undefined);
		rebuild("main again");
		expect(calls).toEqual(["replay", "handoff worker -> main"]);
	});
});
