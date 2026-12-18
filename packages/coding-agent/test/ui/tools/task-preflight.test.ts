import { describe, expect, test } from "bun:test";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import type { TaskToolDetails } from "../../../src/task/task-details";
import { taskPresenter } from "../../../src/ui/tools/task";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

function erroredTaskRows(details: TaskToolDetails | undefined): string[] {
	const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
	const call = new ToolCall({ id: "task-1", name: "task", presenter: taskPresenter, args: {} });
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: "Invalid model selector." }], isError: true, details }, false);
	return plainToolRows(call, env, 90);
}

describe("task preflight error rendering", () => {
	test("renders an error header with empty task details", () => {
		const ordinary = erroredTaskRows(undefined);
		const preflight = erroredTaskRows({ projectAgentsDir: null, results: [], totalDurationMs: 0 });
		expect(preflight.find(Boolean)).toBe(ordinary.find(Boolean));
		expect(preflight.join("\n")).toContain("Invalid model selector.");
	});
});
