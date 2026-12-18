/**
 * A peer message the Supervisor bridge delivers late must show its send time,
 * not the injection time: a 25-minute-old message used to read "just now".
 * Cards are built from `irc:incoming` custom-message details, as a transcript
 * replay builds them.
 */
import { describe, expect, it, setSystemTime } from "bun:test";
import { createRoot, isUiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/irc";
import { IrcMessageCard } from "../../../src/ui/tools/irc";
import { ircMessage } from "../../../src/ui/transcript/messages/async-cards";

const theme = loadThemeSync("dark");
const NOW = 1_800_000_000_000;

function header(timestamp: number, details: Record<string, unknown>): string {
	const message = ircMessage("irc:incoming", { from: "agt_peer", message: "status update", ...details }, timestamp);
	if (!message) throw new Error("expected an IRC card");
	setSystemTime(new Date(NOW));
	try {
		return createRoot(dispose => {
			try {
				const node = IrcMessageCard({ message, expanded: () => false });
				if (!isUiNode(node)) throw new Error("expected an IRC card node");
				const rows = paintNode(staticEnvironment(theme, { now: NOW }), node, 200).rows;
				return rows.map(row => Bun.stripANSI(row)).find(row => row.includes("agt_peer")) ?? "";
			} finally {
				dispose();
			}
		});
	} finally {
		setSystemTime();
	}
}

describe("IRC delivery age", () => {
	it("shows send age and 'delivered now' for a message delivered 25 minutes late", () => {
		const line = header(NOW - 2_000, { sentAt: NOW - 25 * 60_000 });
		expect(line).toContain("sent 25m ago · delivered now");
		expect(line).not.toContain("just now");
	});

	it("keeps the plain age when delivery lag is within a minute", () => {
		const line = header(NOW - 5 * 60_000, { sentAt: NOW - 5 * 60_000 - 30_000 });
		expect(line).toContain("5m ago");
		expect(line).not.toContain("delivered");
	});

	it("ages a replayed late delivery from both timestamps", () => {
		const line = header(NOW - 3_600_000, { sentAt: NOW - 2 * 3_600_000 });
		expect(line).toContain("sent 2h ago · delivered 1h ago");
	});

	it("ignores a malformed sentAt and falls back to the injection time", () => {
		const line = header(NOW - 2 * 60_000, { sentAt: "yesterday" });
		expect(line).toContain("2m ago");
		expect(line).not.toContain("sent");
	});
});
