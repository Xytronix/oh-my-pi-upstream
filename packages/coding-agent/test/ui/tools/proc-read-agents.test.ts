import { describe, expect, it } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/proc-read";
import type { AgentActivitySnapshot } from "../../../src/tools/details/wait";
import { type ProcReadDetails, procReadPresenter } from "../../../src/ui/tools/proc-read";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const agent: AgentActivitySnapshot = {
	id: "sub_sender-7",
	name: "Map\u0000le\nScout\u202e",
	sessionTitle: "Dependency\taudit turn",
	route: "supervisor",
	activity: "reviewing dependencies",
	ageMs: 3_600_000,
	durationMs: 8_000,
	status: "running",
	live: true,
};

function procTable(snapshot: AgentActivitySnapshot): string {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "proc-1", name: "read", presenter: procReadPresenter, args: { path: "proc://" } });
	call.setExpanded(true);
	call.setExecutionStarted();
	const proc: ProcReadDetails = { jobs: [], daemons: [], agents: [snapshot] };
	call.updateResult({ content: [{ type: "text", text: "" }], details: { proc } }, false);
	return plainToolRows(call, env, 420).join("\n");
}

describe("proc:// agent activity rows", () => {
	it("shows the peer identity, activity and current runtime, not registration age", () => {
		const output = procTable(agent);
		for (const part of [agent.id, "Map", "le", "Scout", "Dependency audit turn", "supervisor", agent.activity!])
			expect(output).toContain(part);
		expect(output).not.toContain("\u0000");
		expect(output).not.toContain("\u202e");
		expect(output).toMatch(/\belapsed\b/);
		expect(output).toMatch(/\b8(?:\.0)?s\b/);
		expect(output).not.toMatch(/\bregistered\b|\b1h\b/);
	});

	it.each(["done", "error", "canceled", "timed_out"] as const)(
		"keeps a terminal %s result draining with its frozen runtime",
		status => {
			const output = procTable({ ...agent, status });
			expect(output).toContain(status);
			expect(output).toMatch(/\bdraining\b/);
			expect(output).toMatch(/\bran\b/);
			expect(output).toMatch(/\b8(?:\.0)?s\b/);
			expect(output).not.toMatch(/\belapsed\b|\bregistered\b|\b1h\b/);
		},
	);

	it("shows registration age explicitly when no runtime was observed", () => {
		const output = procTable({ ...agent, durationMs: undefined });
		expect(output).toMatch(/\bregistered\b/);
		expect(output).toMatch(/\b1h\b/);
		expect(output).toMatch(/\bago\b/);
		expect(output).not.toMatch(/\b(?:elapsed|ran)\b/);
	});
});
