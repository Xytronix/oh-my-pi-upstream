import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { SupervisorMessageAssembler } from "../../src/registry/supervisor-events";

function toolCallOf(event: ReturnType<SupervisorMessageAssembler["apply"]>) {
	expect(event?.type).toBe("message_update");
	if (event?.type !== "message_update") throw new Error("expected message_update");
	const block = (event.message as AssistantMessage).content[0];
	expect(block?.type).toBe("toolCall");
	if (block?.type !== "toolCall") throw new Error("expected toolCall");
	return block;
}

describe("SupervisorMessageAssembler tool identity", () => {
	test("seeds a tool card from delta toolCallMetadata when the frame has no partial snapshot", () => {
		const assembler = new SupervisorMessageAssembler();
		const started = assembler.apply("msg-1", {
			type: "toolcall_start",
			contentIndex: 0,
			toolCallMetadata: {
				id: "call-read",
				name: "read",
				intent: "open the file",
				customWireName: "apply_patch",
			},
		});
		expect(JSON.parse(JSON.stringify(toolCallOf(started)))).toEqual({
			type: "toolCall",
			id: "call-read",
			name: "read",
			arguments: {},
			intent: "open the file",
			customWireName: "apply_patch",
		});

		const upgraded = assembler.apply("msg-1", {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: '{"path":',
			toolCallMetadata: { id: "call-read", name: "read" },
		});
		expect(toolCallOf(upgraded).id).toBe("call-read");
		expect(toolCallOf(upgraded).name).toBe("read");
	});

	test("upgrades a placeholder card and does not replace a real id", () => {
		const assembler = new SupervisorMessageAssembler();
		const placeholder = assembler.apply("msg-1", { type: "toolcall_start", contentIndex: 0 });
		expect(toolCallOf(placeholder).id).toBe("call-0");
		expect(toolCallOf(placeholder).name).toBe("");

		const named = assembler.apply("msg-1", {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "{",
			toolCallMetadata: { id: "call-real", name: "bash", intent: "list files" },
		});
		expect(toolCallOf(named)).toMatchObject({
			id: "call-real",
			name: "bash",
			intent: "list files",
		});

		const kept = assembler.apply("msg-1", {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "}",
			toolCallMetadata: { id: "call-other", name: "write" },
		});
		expect(toolCallOf(kept).id).toBe("call-real");
		expect(toolCallOf(kept).name).toBe("bash");
	});

	test("keeps a tool id that arrived before metadata", () => {
		const message = {
			role: "assistant",
			content: [{ type: "toolCall", id: "call-kept", name: "read", arguments: {} }],
		} as AssistantMessage;
		const assembler = new SupervisorMessageAssembler();
		assembler.apply("msg-1", { type: "start", partial: message });
		const event = assembler.apply("msg-1", {
			type: "toolcall_delta",
			contentIndex: 0,
			delta: "{}",
			id: "call-kept",
			name: "read",
			toolCallMetadata: { id: "call-other", name: "write", intent: "list files" },
		});
		expect(toolCallOf(event)).toMatchObject({ id: "call-kept", name: "read", intent: "list files" });
	});
});
