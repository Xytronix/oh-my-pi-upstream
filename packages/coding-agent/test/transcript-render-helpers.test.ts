import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Usage } from "@oh-my-pi/pi-ai";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { CustomMessage } from "../src/session/transcript/messages";
import {
	assistantUsageIsBilled,
	splitAssistantMessageToolTimeline,
} from "../src/session/transcript/transcript-render-helpers";
import "../src/ui/styles/messages";
import { printRows } from "../src/ui/print-rows";
import { AsyncResult } from "../src/ui/transcript/messages/async-cards";

function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

/** The transcript's async-result card for `message`, one string per row. */
function asyncResultRows(message: CustomMessage, width: number): string[] {
	return printRows(() => AsyncResult({ message, expanded: false, visible: true }), width).map(line =>
		Bun.stripANSI(line),
	);
}

describe("assistantUsageIsBilled", () => {
	it("suppresses the token badge only for turns that consumed nothing", () => {
		expect(assistantUsageIsBilled(usage())).toBe(false);
	});

	it("preserves cost transparency for empty replies whose prompt still cost input tokens", () => {
		expect(assistantUsageIsBilled(usage({ input: 321 }))).toBe(true);
		expect(assistantUsageIsBilled(usage({ output: 0, cacheRead: 512 }))).toBe(true);
		expect(assistantUsageIsBilled(usage({ cacheWrite: 128 }))).toBe(true);
		expect(assistantUsageIsBilled(usage({ premiumRequests: 1 }))).toBe(true);
	});
});

describe("assistant message tool timeline", () => {
	it("keeps interleaved Chat Completions prose intact around tool calls", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "All rejections confirmed. Clean up the smoke session, then close out th" },
				{ type: "toolCall", id: "call_ssh", name: "bash", arguments: {} },
				{ type: "toolCall", id: "call_cmux", name: "bash", arguments: {} },
				{ type: "text", text: "e last todos." },
			],
			api: "openai-completions",
			provider: "bifrost",
			model: "factory/gpt-6-luna",
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 1,
		} satisfies AgentMessage;
		const before = structuredClone(message);

		const timeline = splitAssistantMessageToolTimeline(message);

		expect(
			timeline.beforeTools.content
				.filter(block => block.type === "text")
				.map(block => block.text)
				.join(""),
		).toBe("All rejections confirmed. Clean up the smoke session, then close out the last todos.");
		expect(timeline.afterToolCalls.size).toBe(0);
		expect(timeline.lastToolCallId).toBe("call_cmux");
		expect(message).toEqual(before);
	});

	it("keeps Cursor progress prose after its tool card", () => {
		const message = {
			role: "assistant",
			content: [
				{ type: "text", text: "Checking the workspace." },
				{ type: "toolCall", id: "call_cursor", name: "bash", arguments: {} },
				{ type: "text", text: "Workspace checked." },
			],
			api: "cursor-agent",
			provider: "cursor",
			model: "composer-2.5",
			usage: usage(),
			stopReason: "toolUse",
			timestamp: 1,
		} satisfies AgentMessage;

		const timeline = splitAssistantMessageToolTimeline(message);

		expect(timeline.beforeTools.content).toEqual([{ type: "text", text: "Checking the workspace." }]);
		expect(timeline.afterToolCalls.get("call_cursor")?.content).toEqual([
			{ type: "text", text: "Workspace checked." },
		]);
	});
});

describe("async result transcript replay", () => {
	it("does not turn missing or unfamiliar legacy outcomes into successful jobs", () => {
		for (const status of [undefined, "future-terminal-state"]) {
			const message: CustomMessage = {
				role: "custom",
				customType: "async-result",
				content: "legacy completion",
				display: true,
				timestamp: 1,
				details: { jobId: "legacy-job", type: "bash", status },
			};
			const rendered = asyncResultRows(message, 120).join("\n");
			expect(rendered).toContain(currentTheme().symbols.symbol("status.warning"));
			expect(rendered).toContain("unknown");
			expect(rendered).not.toContain("completed");
		}
	});

	it("omits unconfirmed or invalid terminal durations instead of displaying fabricated elapsed time", () => {
		const render = (durationMs?: number) =>
			asyncResultRows(
				{
					role: "custom",
					customType: "async-result",
					content: "completed",
					display: true,
					timestamp: 1,
					details: {
						jobs: [
							{
								jobId: "external-job",
								agentId: "ReviewWorker",
								label: "Review",
								status: "completed",
								durationMs,
							},
						],
					},
				},
				120,
			);
		const unknown = render();
		expect(render(-1)).toEqual(unknown);
		expect(render(Number.NaN)).toEqual(unknown);
		expect(render(Number.POSITIVE_INFINITY)).toEqual(unknown);
		expect(render(0)).not.toEqual(unknown);
		expect(render(5000)).not.toEqual(unknown);
	});

	it("keeps a long worker title out of the completion header so the header stays one line", () => {
		const title = "Investigate the remote queue backlog ".repeat(4).trim();
		const lines = asyncResultRows(
			{
				role: "custom",
				customType: "async-result",
				content: "completed",
				display: true,
				timestamp: 1,
				details: {
					jobs: [
						{
							jobId: "sub_20261017_a1",
							status: "completed",
							durationMs: 141_000,
							execution: {
								backend: "supervisor",
								jobId: "sub_20261017_a1",
								name: "Builder",
								sessionTitle: title,
							},
						},
					],
				},
			},
			80,
		);
		const header = lines.findIndex(line => line.includes("Builder"));
		expect(lines[header]).toContain("sub_20261017_a1");
		expect(lines[header]).toContain("completed");
		expect(lines[header]).toContain("2m21s");
		expect(lines[header]).not.toContain("Investigate");
		expect(lines.some(line => line.includes("Investigate the remote queue backlog"))).toBe(true);
	});
});
