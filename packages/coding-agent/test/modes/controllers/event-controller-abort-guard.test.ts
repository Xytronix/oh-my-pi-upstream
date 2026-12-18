/**
 * `EventController`'s post-turn desktop notifications read the settled turn's outcome from the
 * `agent_end` event's own `messages`, never the mutable active context: a classifier refusal is
 * pruned from active context before `agent_end` fires, so reading it would drop the error toast or
 * pair a misleading "Complete" with an error/abort.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { cfgCompletionNotify, cfgErrorNotify } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as titleGenerator from "@oh-my-pi/pi-coding-agent/utils/title-generator";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { feed } from "../../helpers/tcodingagen17";
import { sessionEvents } from "../../helpers/ucodingagen14";

type StopReason = "stop" | "aborted" | "error";
type AgentEnd = Extract<AgentSessionEvent, { type: "agent_end" }>;

const originalWarp = process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
let notify: Mock<typeof terminalSession.notifyTerminal>;

beforeAll(() => initTheme());

beforeEach(async () => {
	resetSettingsForTest();
	delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	await Settings.init({ inMemory: true, cwd: fs.mkdtempSync(path.join(os.tmpdir(), "omp-abortguard-")) });
	notify = vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	if (originalWarp === undefined) delete process.env.WARP_CLI_AGENT_PROTOCOL_VERSION;
	else process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = originalWarp;
});

function message(stopReason: StopReason): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "hello" }],
		stopReason,
		usage: { inputTokens: 0, outputTokens: 0 },
		timestamp: Date.now(),
	} as unknown as AssistantMessage;
}

const agentEnd = (...reasons: StopReason[]): AgentEnd =>
	({ type: "agent_end", messages: reasons.map(message) }) as AgentEnd;
const retryStart = { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 100, errorMessage: "overloaded" };
const retryEnd = (success: boolean) => ({ type: "auto_retry_end", success, attempt: 1 });

/** A controller whose `viewSession` has no last assistant message (the refusal was pruned). */
function controller(notifications: { completion?: "on" | "off"; error?: "on" | "off" } = {}) {
	if (notifications.completion) cfgCompletionNotify.override(settings, notifications.completion);
	if (notifications.error) cfgErrorNotify.override(settings, notifications.error);
	const ctx = createInteractiveModeContext({
		sessionManager: { getSessionName: () => "test-session" },
		viewSession: { getLastAssistantMessage: () => undefined },
	});
	return new EventController(ctx);
}

const completeToast = expect.objectContaining({ body: "Complete", type: "completion" });
const errorToast = expect.objectContaining({ body: "Stopped with error", type: "error", title: "test-session" });

describe("EventController notifications", () => {
	it.each<[string, StopReason[], number]>([
		["aborted", ["aborted"], 0],
		["error", ["error"], 0],
		["stop", ["stop"], 1],
		["no assistant message", [], 1],
	])("completion toast for %s", (_label, reasons, calls) => {
		controller({ completion: "on" }).sendCompletionNotification(agentEnd(...reasons));
		expect(notify).toHaveBeenCalledTimes(calls);
		if (calls) expect(notify).toHaveBeenCalledWith(completeToast);
	});

	it("skips the completion toast when completion.notify is off or the Warp CLI-agent protocol is active", () => {
		controller({ completion: "off" }).sendCompletionNotification(agentEnd("stop"));
		cfgCompletionNotify.override(settings, "on");
		process.env.WARP_CLI_AGENT_PROTOCOL_VERSION = "1";
		controller().sendCompletionNotification(agentEnd("stop"));
		expect(notify).not.toHaveBeenCalled();
	});

	it.each<[string, StopReason[], number]>([
		["error", ["error"], 1],
		["last of several messages", ["stop", "error"], 1],
		["aborted", ["aborted"], 0],
		["stop", ["stop"], 0],
	])("error toast for %s", (_label, reasons, calls) => {
		controller({ error: "on" }).sendErrorNotification(agentEnd(...reasons));
		expect(notify).toHaveBeenCalledTimes(calls);
		if (calls) expect(notify).toHaveBeenCalledWith(errorToast);
	});

	it("honors error.notify=off without changing completion notifications", () => {
		controller({ error: "off", completion: "on" }).sendErrorNotification(agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
		controller().sendCompletionNotification(agentEnd("stop"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(completeToast);
	});

	it("fires only the error toast, never a paired 'Complete', for one error-ending turn", async () => {
		await feed(controller({ error: "on", completion: "on" }), agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(errorToast);
	});
});

describe("EventController error toast while auto-retry is pending", () => {
	it("keeps suppression when the next attempt starts before the failed agent_end settles", async () => {
		await feed(controller({ error: "on" }), retryStart, { type: "agent_start" }, agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
	});

	it("clears the retry latch when the view retargets to a session that is not retrying", async () => {
		const target = controller({ error: "on" });
		await feed(target, retryStart);
		target.resetTranscriptAnchors();
		await feed(target, agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it("fires nothing when the retry recovers", async () => {
		await feed(
			controller({ error: "on", completion: "off" }),
			retryStart,
			agentEnd("error"),
			retryEnd(true),
			agentEnd("stop"),
		);
		expect(notify).not.toHaveBeenCalled();
	});

	it("suppresses every agent_end until auto_retry_end settles the lifecycle", async () => {
		// `AgentSession` coalesces mid-retry `agent_end`s, so only `auto_retry_end` says a retry settled.
		const target = controller({ error: "on", completion: "off" });
		await feed(target, retryStart, agentEnd("error"), agentEnd("error"));
		expect(notify).not.toHaveBeenCalled();
		await feed(target, retryEnd(false), agentEnd("error"));
		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(errorToast);
	});
});

/** A yielded pause nothing the session scheduled resumes: only outside work can. */
const awaitingPause = () => ({ type: "agent_pause", messages: [message("stop")], yielded: true, awaiting: true });

/** Stub main session whose run is paused on one background job until `end()` closes the run. */
function makeAwaitingContext() {
	let runActive = true;
	const ctx = createInteractiveModeContext({
		sessionManager: { getSessionName: () => "test-session" },
		session: {
			get isRunActive() {
				return runActive;
			},
			get wakeSources() {
				return runActive ? { jobs: ["job-1"], agents: [], queued: false } : undefined;
			},
		},
	});
	const end = () => {
		runActive = false;
	};
	return { ctx, end };
}

describe("EventController terminal title across agent_pause", () => {
	const pause = (yielded: boolean) => ({ type: "agent_pause", messages: [message("stop")], yielded, awaiting: false });

	/** A controller subscribed to the main session; `send` emits events from it and lets their handling settle. */
	function spied(session?: object) {
		const title = vi.spyOn(titleGenerator, "setTerminalTitleState").mockImplementation(() => {});
		const events = sessionEvents();
		const ctx = createInteractiveModeContext({
			sessionManager: { getSessionName: () => "test-session" },
			viewSession: { getLastAssistantMessage: () => undefined },
			session: { ...session, subscribe: events.subscribe },
		});
		const activityEnd = vi.spyOn(ctx.statusLine, "markActivityEnd");
		const controller = new EventController(ctx);
		controller.subscribeToAgent();
		const send = async (event: object) => {
			events.emit(event as AgentSessionEvent);
			await controller.runSerialized(async () => {});
		};
		return { ctx, title, activityEnd, send };
	}

	it("keeps the working title and skips teardown at a pause, but flushes a deferred model switch and queued command output", async () => {
		const { ctx, title, activityEnd, send } = spied();
		const modelSwitch = vi.spyOn(ctx, "flushPendingModelSwitch");
		const commandOutput = vi.spyOn(ctx, "flushPendingCommandOutput");
		await send(pause(false));
		expect(title).not.toHaveBeenCalledWith("idle");
		expect(activityEnd).not.toHaveBeenCalled();
		expect(modelSwitch).toHaveBeenCalledTimes(1);
		expect(commandOutput).toHaveBeenCalledTimes(1);
	});

	it("keeps the working title at a yielded pause that queued input resumes", async () => {
		const { title, activityEnd, send } = spied({ queuedMessageCount: 1, isRunActive: true });
		await send(pause(true));
		expect(title).not.toHaveBeenCalledWith("idle");
		expect(activityEnd).not.toHaveBeenCalled();
	});

	it("clears the Working loader at an awaiting pause and completes only at the run's agent_end", async () => {
		// The model has handed control back while its background job still runs.
		// A cancelled or acknowledged job never delivers a wake; the session then
		// ends the run with `agent_end`, which performs the deferred finish.
		cfgCompletionNotify.override(settings, "on");
		const { ctx, end } = makeAwaitingContext();
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);
		await feed(controller, awaitingPause());
		// The model's Working row is dropped; main remounts it as the named wait on the job.
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBe("turn");
		expect(ctx.setWorkingMessage).toHaveBeenCalledWith(expect.any(Function));
		// The job can still wake the run, so it has not completed yet.
		expect(notify).not.toHaveBeenCalled();

		end();
		await feed(controller, agentEnd("stop"));
		expect(notify).toHaveBeenCalledWith(expect.objectContaining({ type: "completion" }));
		expect(ctx.working).toBeUndefined();
	});

	it("clears the Working loader at an awaiting pause in a focused view too", async () => {
		const { ctx } = makeAwaitingContext();
		Object.assign(ctx, { focusedAgentId: "Worker" });
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);
		await feed(controller, awaitingPause());
		expect(ctx.working).toBeUndefined();
	});

	it("keeps the woken run's Working loader when background work resumes the agent", async () => {
		const { ctx } = makeAwaitingContext();
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);
		await feed(controller, awaitingPause());
		// The model's Working row stops; the named, interruptible wait owns its replacement.
		expect(ctx.clearWorking).toHaveBeenCalledTimes(1);
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBe("turn");
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith(expect.any(Function));
		expect(controller.isAwaitingAsyncWork()).toBe(true);
		// The job result woke the loop: the pause must not have stopped the woken run's loader.
		Object.assign(ctx.session, { isStreaming: true });
		await feed(controller, { type: "agent_start" });
		expect(ctx.working).toBe("turn");
		// The row stops naming the wait and follows the woken loop again.
		expect(ctx.setWorkingMessage).toHaveBeenLastCalledWith();
		expect(controller.isAwaitingAsyncWork()).toBe(false);
		// The woken run's own agent_end finalizes it.
		expect(
			(ctx.clearWorking as unknown as Mock<(kind?: string) => boolean>).mock.calls.filter(
				([kind]) => kind === "turn",
			),
		).toHaveLength(1);
	});

	it("transitions to idle and tears down on the terminal agent_end", async () => {
		const { title, activityEnd, send } = spied();
		await send(agentEnd("stop"));
		expect(title).toHaveBeenCalledWith("idle");
		expect(activityEnd).toHaveBeenCalledTimes(1);
	});
});
