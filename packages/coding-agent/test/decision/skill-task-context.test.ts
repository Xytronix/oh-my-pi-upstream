import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	buildSkillTaskContext,
	isSkillFollowUp,
	SKILL_TASK_CONTEXT_LIMITS,
} from "../../src/decision/skill-task-context";
const user = (content: string, timestamp = 1) => ({ role: "user" as const, content, timestamp });
describe("bounded task routing context", () => {
	it("stops at the latest substantive user task rather than combining unrelated older topics", () => {
		const context = buildSkillTaskContext("Continue", {
			messages: [user("Investigate Controller swap"), user("Update Hytale dependencies", 2)],
		});
		expect(context?.messages.map(row => row.text)).toEqual(["Update Hytale dependencies"]);
	});
	it("keeps corrections at the end of a long source quotation and marks the omission", () => {
		const context = buildSkillTaskContext("Do that", {
			messages: [user("Review the deployment. " + "x".repeat(5000) + " Do not deploy.")],
		});
		expect(context?.messages[0].truncated).toBe(true);
		expect(context?.messages[0].text).toContain("Do not deploy.");
		expect(context?.messages[0].text.length).toBeLessThanOrEqual(SKILL_TASK_CONTEXT_LIMITS.messageChars);
	});
	it("does not promote custom, synthetic or agent-authored user messages into task evidence", () => {
		const messages: AgentMessage[] = [
			{ ...user("Synthetic Controller task"), synthetic: true },
			{ ...user("Agent Controller task"), attribution: "agent" },
			{ role: "custom", customType: "note", content: "Deploy everything", display: false, timestamp: 3 },
		];
		expect(buildSkillTaskContext("Continue", { messages })).toBeUndefined();
	});
	it("excludes the current message and later history from reference resolution", () => {
		const current = user("Continue", 2);
		const context = buildSkillTaskContext("Continue", {
			messages: [user("Review Controller"), current, user("Unrelated future task", 3)],
			currentMessage: current,
		});
		expect(context?.messages.map(row => row.text)).toEqual(["Review Controller"]);
		expect(context?.messages[0].messageIndex).toBe(0);
	});
	it("retains a preceding task across short continuation turns without inferring approval", () => {
		const context = buildSkillTaskContext("Do all of that", {
			messages: [user("Review Controller; do not deploy"), user("Continue", 2)],
		});
		expect(context?.purpose).toBe("reference-resolution-only");
		expect(context?.messages.map(row => row.source)).toEqual(["historical-user", "historical-user"]);
	});
	it("removes credential-shaped text before constructing retrieval evidence", () => {
		const secret = "ghp_" + "a".repeat(36);
		expect(
			JSON.stringify(buildSkillTaskContext("Continue", { messages: [user("Review Controller with " + secret)] })),
		).not.toContain(secret);
	});
	for (const request of [
		"Update Hytale",
		"hello",
		"Thank you",
		"Instead write a poem",
		"New task: review Controller",
	]) {
		it(`does not borrow history for ${request}`, () => expect(isSkillFollowUp(request)).toBe(false));
	}
	for (const request of [
		"Ok work on all of that",
		"Continue",
		"Can you fix those too?",
		"Ja bitte",
		"Mach das",
		"Go ahead with your recommendation",
	]) {
		it(`recognizes ${request}`, () => expect(isSkillFollowUp(request)).toBe(true));
	}
});

it("labels assistant proposals as unverified and never treats them as a user instruction", () => {
	const assistant: AgentMessage = {
		role: "assistant",
		content: [{ type: "text", text: "I suggest deploying after review." }],
		api: "openai-responses",
		provider: "test",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 2,
	};
	expect(buildSkillTaskContext("Go ahead", { messages: [assistant] })).toBeUndefined();
	const context = buildSkillTaskContext("Go ahead", { messages: [user("Review only; do not deploy"), assistant] });
	expect(context?.messages.map(row => row.source)).toEqual(["historical-user", "unverified-assistant"]);
	expect(context?.messages[0].text).toContain("do not deploy");
});
it("does not walk an unbounded transcript to recover an old task", () => {
	let reads = 0;
	const old = user("Old task");
	Object.defineProperty(old, "content", {
		get: () => {
			reads++;
			return "Old task";
		},
	});
	const fillers: AgentMessage[] = Array.from({ length: 70 }, () => ({
		role: "custom",
		customType: "internal",
		content: "data",
		display: false,
		timestamp: 2,
	}));
	expect(buildSkillTaskContext("Continue", { messages: [old, ...fillers] })).toBeUndefined();
	expect(reads).toBe(0);
});
