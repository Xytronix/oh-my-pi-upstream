/**
 * A detached worker view (a parked agent's snapshot, a Supervisor child) is drawn over the main
 * session, so `viewSession` is the main one: its requests must not mount or mark replies there,
 * and the tool results it has buffered are not the view's.
 */
import { describe, expect, it, vi } from "bun:test";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { AssistantView } from "@oh-my-pi/pi-coding-agent/modes/types";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;

function fixture(backend: "native" | "supervisor") {
	const requests = new RequestMonitor();
	const ctx = createInteractiveModeContext({
		session: { requests },
		focusedAgentId: "Worker",
		focusedWorker: { backend, isStreaming: false },
	});
	const controller = new EventController(ctx);
	controller.watchRequests(ctx.session);
	const views: AssistantView[] = [];
	const present = ctx.presentAssistant;
	ctx.presentAssistant = vi.fn((...args: Parameters<typeof present>) => {
		const view = present(...args);
		views.push(view);
		return view;
	});
	/** Let the queued request-start handler run. */
	const settle = () => controller.runSerialized(async () => {});
	return { ctx, requests, controller, views, settle };
}

describe("EventController pending replies in a detached worker view", () => {
	it("mounts no reply for a request the main session sent", async () => {
		const { requests, views, settle } = fixture("native");
		requests.begin(model);
		await settle();

		expect(views).toHaveLength(0);
	});

	it("leaves the main session's live request off the worker's reply", async () => {
		const { requests, controller, views, settle } = fixture("supervisor");
		requests.begin(model);
		await settle();
		await controller.handleEvent({ type: "message_start", message: assistantMessage([]) });

		expect(views).toHaveLength(1);
		expect(views[0]!.request.peek()).toBeUndefined();
	});

	it("draws none of the main session's buffered tool replies when the view restores its results", () => {
		const { ctx, controller, views } = fixture("supervisor");
		const buffered: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "bash-1",
			toolName: "bash",
			content: [],
			details: { replies: ["A reply the main session's command wrote."] },
			isError: false,
			timestamp: 1,
		};
		vi.spyOn(ctx.session.agent, "getPendingToolResults").mockReturnValue([buffered]);
		controller.restorePendingToolResults();

		expect(views).toHaveLength(0);
	});
});
