import { describe, expect, it } from "bun:test";
import { displayToolArgs, summarizeToolArgs, supervisorAgentName } from "../../src/tools/agent-name";

const SLEEP_TASK = "Run bash: ls /tmp/omp-sup-demo; then sleep 90 with bash; then reply with a two-line haiku";

describe("supervisorAgentName", () => {
	it("derives two CamelCase tokens and drops shell, path, and stopword noise", () => {
		expect(supervisorAgentName({ task: SLEEP_TASK })).toBe("SleepHaiku");
		expect(supervisorAgentName({ task: "Compute the remote result" })).toBe("ComputeRemote");
		expect(supervisorAgentName({ task: "Review the authentication middleware" })).toBe("ReviewAuthentication");
	});

	it("keeps an explicit identifier and ignores a sentence-shaped backend title", () => {
		expect(supervisorAgentName({ requested: "tmuxHaiku", task: "anything else" })).toBe("TmuxHaiku");
		expect(supervisorAgentName({ title: "SleepHaiku", task: "unrelated work" })).toBe("SleepHaiku");
		expect(supervisorAgentName({ title: SLEEP_TASK, task: "sleep then haiku" })).toBe("SleepHaiku");
		expect(supervisorAgentName({ requested: "sub_bridge", task: "Compute the remote result" })).toBe("ComputeRemote");
	});

	it("derives a phrase the caller asked for, and hashes empty text stably", () => {
		expect(supervisorAgentName({ requested: "sleep haiku", task: SLEEP_TASK })).toBe("SleepHaiku");
		const hashed = supervisorAgentName({ task: "" });
		expect(hashed).toMatch(/^[A-Z][A-Za-z]+$/);
		expect(supervisorAgentName({ task: "" })).toBe(hashed);
	});
});

describe("tool argument previews", () => {
	it("prefers the command and hides raw JSON", () => {
		expect(summarizeToolArgs({ command: "sleep 90", timeout: 120 })).toBe("sleep 90");
		expect(displayToolArgs('{"command":"sleep 90","timeout":120}')).toBe("sleep 90");
		expect(displayToolArgs('{"timeout":120}')).toBe("");
		expect(displayToolArgs("src/session/agent-session.ts")).toBe("src/session/agent-session.ts");
	});
});
