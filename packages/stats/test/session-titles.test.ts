import { describe, expect, it } from "bun:test";
import {
	deriveSessionTitle,
	isGenericTitle,
	meaningfulLine,
	subagentTaskName,
	userMessageText,
} from "../src/sources/titles";

const ASSIGNMENT =
	"Complete assignment thoroughly:\n\n# Target\nWorktree `/tmp/x`: fix the gateway route\n\n# Change\n1. …";

describe("session titles", () => {
	it("recognizes harness preambles but not real titles", () => {
		expect(isGenericTitle("Complete assignment thoroughly:")).toBe(true);
		expect(isGenericTitle("  complete assignment thoroughly  ")).toBe(true);
		expect(isGenericTitle("<local-command-caveat>Caveat: The messages below were generated")).toBe(true);
		expect(isGenericTitle("")).toBe(true);
		expect(isGenericTitle(null)).toBe(true);
		expect(isGenericTitle("Complete assignment thoroughly: fix X")).toBe(false);
		expect(isGenericTitle("Merge and deploy update")).toBe(false);
	});

	it("takes the first meaningful line, skipping preambles and structural headings", () => {
		expect(meaningfulLine(ASSIGNMENT)).toBe("Worktree `/tmp/x`: fix the gateway route");
		expect(meaningfulLine("\n## Plan the release\nsteps")).toBe("Plan the release");
		expect(meaningfulLine("Complete assignment thoroughly:\n\n")).toBeNull();
		expect(meaningfulLine(`${"x".repeat(250)}`)).toHaveLength(200);
	});

	it("prefers a recorded title, then the subagent task, then the first user line", () => {
		expect(
			deriveSessionTitle({
				recorded: ["Complete assignment thoroughly:", "Named session"],
				firstUserText: ASSIGNMENT,
			}),
		).toBe("Named session");
		expect(
			deriveSessionTitle({
				recorded: [null, "Complete assignment thoroughly:"],
				taskName: "StatsSessionsUI",
				firstUserText: ASSIGNMENT,
			}),
		).toBe("StatsSessionsUI: Worktree `/tmp/x`: fix the gateway route");
		expect(deriveSessionTitle({ taskName: "Scout", firstUserText: "Complete assignment thoroughly:" })).toBe("Scout");
		expect(deriveSessionTitle({ firstUserText: "<command-name>/clear</command-name>\nWhy is sync slow?" })).toBe(
			"Why is sync slow?",
		);
		expect(deriveSessionTitle({ recorded: ["Complete assignment thoroughly:"] })).toBeNull();
	});

	it("names subagents by their transcript stem and reads user text blocks", () => {
		expect(subagentTaskName("/s/-tmp/2026-10-03T19-30-54-809Z_01a1/StatsSessionsUI.jsonl")).toBe("StatsSessionsUI");
		expect(subagentTaskName("/s/-tmp/2026-10-03T19-30-54-809Z_01a1033f.jsonl")).toBeNull();
		expect(subagentTaskName("ledger:farm:01a1033f-7cd9-7743-a516-42092de5140a")).toBeNull();
		expect(subagentTaskName(null)).toBeNull();
		expect(userMessageText([{ type: "image" }, { type: "text", text: " " }, { type: "text", text: "Fix it" }])).toBe(
			"Fix it",
		);
		expect(userMessageText("plain")).toBe("plain");
		expect(userMessageText(42)).toBeNull();
	});
});
