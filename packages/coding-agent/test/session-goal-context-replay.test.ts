import { expect, it } from "bun:test";
import { SessionManager } from "../src/session/session-manager";
import { getLatestTodoPhasesFromEntries, USER_TODO_EDIT_CUSTOM_TYPE } from "../src/tools/todo";

it("keeps current todo state without replaying historical goal snapshots after compaction", () => {
	const manager = SessionManager.inMemory();
	const old = manager.appendCustomMessageEntry(
		"goal-mode-context",
		"<goal>Retired goal</goal><todo_context>Retired task</todo_context>",
		false,
	);
	manager.appendMessage({ role: "user", content: "Continue the current goal", timestamp: 1 });
	const phases = [{ name: "Current", tasks: [{ content: "Current task", status: "in_progress" as const }] }];
	manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, { phases });
	manager.appendCompaction("Current work summary", undefined, old, 120_000);

	const context = manager.buildSessionContext();
	expect(
		context.messages.some(message => message.role === "custom" && message.customType === "goal-mode-context"),
	).toBe(false);
	expect(
		context.messages.some(message => message.role === "user" && message.content === "Continue the current goal"),
	).toBe(true);
	expect(getLatestTodoPhasesFromEntries(manager.getBranch())).toEqual(phases);
	// Journal history is still available for inspection; it is not live model input.
	const historical = manager
		.buildSessionContext({ transcript: true })
		.messages.find(message => message.role === "custom" && message.customType === "goal-mode-context");
	expect(historical?.role === "custom" ? historical.content : undefined).toBe(
		"<goal>Retired goal</goal><todo_context>Retired task</todo_context>",
	);
});
