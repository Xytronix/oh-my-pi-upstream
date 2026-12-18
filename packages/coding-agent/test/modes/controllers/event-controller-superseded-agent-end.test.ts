import { beforeEach, describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import * as terminalSession from "@oh-my-pi/pi-tui/driver/session";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { AGENT_START, agentEnd, agentPause, assistantMessage, useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();
beforeEach(() => {
	vi.spyOn(terminalSession, "notifyTerminal").mockImplementation(() => {});
});

/**
 * The working-row lifecycle: `agent_start` shows the turn's row via
 * `ensureWorkingRow`; `agent_end` takes it down. The
 * main session's run state and the viewed session's streaming state are
 * mutable flags the tests drive directly.
 */
function createContext(focused = false) {
	const streamState = {
		mainRunActive: false,
		isStreaming: false,
		loopStreaming: false,
		viewIsStreaming: false,
		viewLoopStreaming: false,
	};
	const ctx = createInteractiveModeContext({
		session: {
			get isRunActive() {
				return streamState.mainRunActive;
			},
			get isStreaming() {
				return streamState.isStreaming;
			},
			agent: {
				state: {
					get isStreaming() {
						return streamState.loopStreaming;
					},
				},
			},
		},
		...(focused
			? {
					focusedAgentId: "Worker",
					viewSession: {
						isCompacting: false,
						getLastAssistantMessage: () => undefined,
						get isStreaming() {
							return streamState.viewIsStreaming;
						},
						agent: {
							state: {
								get isStreaming() {
									return streamState.viewLoopStreaming;
								},
							},
						},
					},
				}
			: {}),
	});
	return { ctx, streamState };
}

const AGENT_END = agentEnd();
const DONE_END = agentEnd([assistantMessage([{ type: "text", text: "result" }])]);

describe("EventController agent_end teardown", () => {
	it("keeps the loader alive when a stale agent_end lands after the resumed turn's agent_start", async () => {
		const { ctx, streamState } = createContext();
		const controller = new EventController(ctx);

		// Turn 1 begins and creates the loader.
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		// User abort of a queued steer: the resumed turn's agent_start arrives and
		// the agent loop is streaming again. The interrupted turn's agent_end is
		// still in flight through the async event pipeline. Session isStreaming
		// alone is not enough — prompt unwind keeps that true after the loop stops.
		streamState.isStreaming = true;
		streamState.loopStreaming = true;
		await controller.handleEvent(AGENT_START);

		// The interrupted turn's agent_end finally propagates. Because the agent is
		// already streaming the resumed turn, it must not tear down the live loader —
		// otherwise "Working…" vanishes while the agent keeps running.
		await controller.handleEvent(AGENT_END);

		expect(ctx.working).toBe("turn");
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();
	});

	it("takes the working row down on the live turn's own final agent_end", async () => {
		const { ctx, streamState } = createContext();
		const controller = new EventController(ctx);

		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		// A genuine turn boundary: the agent loop is idle, so the guard must not
		// fire and the loader is torn down as before. Session isStreaming can still
		// be true while prompt() unwinds; that must not keep the row up.
		streamState.isStreaming = true;
		streamState.loopStreaming = false;
		await controller.handleEvent(AGENT_END);

		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
	});

	it("releases the worker's loader when a focused worker ends while the main session's run goes on", async () => {
		const { ctx, streamState } = createContext(true);
		const controller = new EventController(ctx);

		streamState.viewIsStreaming = true;
		streamState.viewLoopStreaming = true;
		await controller.handleEvent(AGENT_START);

		// The viewed worker finishes; the main session's run keeps going underneath
		// (streaming, or paused awaiting its own jobs).
		streamState.mainRunActive = true;
		streamState.isStreaming = true;
		streamState.viewIsStreaming = false;
		streamState.viewLoopStreaming = false;
		await controller.handleEvent(AGENT_END);

		// A stale "Working…" row would otherwise stay under the finished worker.
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
		expect(ctx.flushPendingModelSwitch).not.toHaveBeenCalled();
		expect(ctx.flushPendingCommandOutput).not.toHaveBeenCalled();
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();
	});

	it("keeps the loader when a stale agent_end lands after the viewed worker started a new turn", async () => {
		const { ctx, streamState } = createContext(true);
		const controller = new EventController(ctx);

		streamState.viewIsStreaming = true;
		streamState.viewLoopStreaming = true;
		await controller.handleEvent(AGENT_START);
		// Main is idle, but the viewed loop already belongs to a fresh turn.
		await controller.handleEvent(AGENT_END);

		expect(ctx.working).toBe("turn");
	});

	it("still tears the ended run down when the next run opened on the viewed main session before its agent_end was handled", async () => {
		const { ctx, streamState } = createContext();
		// The main session is on screen here, so the focused-worker teardown
		// branch cannot be what protects the status: the helper's getter makes
		// `viewSession === session` when no viewSession override is supplied.
		const controller = new EventController(ctx);

		// Run 1 starts and owns the loader / composer activity.
		streamState.mainRunActive = true;
		streamState.isStreaming = true;
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");

		// Real chain order: #checkRun closes run 1 and emits its (stale)
		// agent_end, then #drainStrandedQueuedMessages opens run 2 before the
		// serialized dispatch chain delivers that end. So `isRunActive` is true
		// again when the controller handles the stale end. Run 2's own
		// agent_start follows in the chain — it is NOT dispatched before it, so
		// the agent loop is not streaming yet and the fork's superseded-end guard
		// stays out of the way.
		streamState.mainRunActive = false; // #checkRun closes run 1
		streamState.mainRunActive = true; // #drainStrandedQueuedMessages opens run 2
		await controller.handleEvent(DONE_END);
		expect(ctx.flushPendingModelSwitch).toHaveBeenCalled();
		expect(ctx.clearWorking).toHaveBeenCalledWith("turn");
		expect(ctx.working).toBeUndefined();
		expect(terminalSession.notifyTerminal).toHaveBeenCalled();

		// Run 2's agent_start follows the stale end and re-arms the live run.
		await controller.handleEvent(AGENT_START);
		expect(ctx.working).toBe("turn");
	});

	it("settles the loader while the run awaits only background work", async () => {
		const { ctx } = createContext();
		const controller = new EventController(ctx);

		await controller.handleEvent(AGENT_START);
		await controller.handleEvent(agentPause(true));

		expect(ctx.working).toBeUndefined();
	});

	it("reconciles prompt-unwind activity and unsubscribes the old listener on resubscription", async () => {
		const { ctx, streamState } = createContext();
		const controller = new EventController(ctx);
		const unsubscribe = vi.fn();
		ctx.unsubscribe = unsubscribe;
		await controller.handleEvent(AGENT_START);

		streamState.isStreaming = true;
		streamState.loopStreaming = false;
		controller.subscribeToAgent();

		expect(unsubscribe).toHaveBeenCalledTimes(1);
		expect(ctx.working).toBeUndefined();
	});

	it("reconciles the viewed worker's loop instead of main's session flag on resubscription", async () => {
		const { ctx, streamState } = createContext(true);
		const controller = new EventController(ctx);
		streamState.viewIsStreaming = true;
		streamState.viewLoopStreaming = true;
		await controller.handleEvent(AGENT_START);
		controller.subscribeToAgent();
		expect(ctx.working).toBe("turn");

		// The worker's prompt can still unwind after its own loop stopped, and
		// main's own loop does not keep the viewed worker's chrome up.
		streamState.viewLoopStreaming = false;
		streamState.isStreaming = true;
		streamState.loopStreaming = true;
		controller.subscribeToAgent();
		expect(ctx.working).toBeUndefined();
	});

	it("does not inherit main activity into a parked native worker snapshot", () => {
		const ctx = createInteractiveModeContext({
			session: { isStreaming: true, agent: { state: { isStreaming: true } } },
			focusedAgentId: "Parked",
			focusedWorker: { backend: "native", isStreaming: false },
		});
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);

		controller.subscribeToAgent();

		expect(ctx.working).toBeUndefined();
	});

	it("reconciles Supervisor snapshots without reading main's run state", () => {
		const worker = { isStreaming: true };
		const ctx = createInteractiveModeContext({
			focusedAgentId: "Remote",
			focusedWorker: {
				backend: "supervisor",
				get isStreaming() {
					return worker.isStreaming;
				},
			},
		});
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);

		controller.subscribeToAgent();
		expect(ctx.working).toBe("turn");

		worker.isStreaming = false;
		controller.subscribeToAgent();
		expect(ctx.working).toBeUndefined();
	});

	it("settles a Supervisor end while main streams and the remote job status still says running", async () => {
		const ctx = createInteractiveModeContext({
			session: { isStreaming: true, agent: { state: { isStreaming: true } } },
			focusedAgentId: "Remote",
			focusedWorker: { backend: "supervisor", isStreaming: true },
		});
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		await controller.handleEvent(AGENT_END);

		expect(ctx.working).toBeUndefined();
		expect(ctx.flushPendingModelSwitch).not.toHaveBeenCalled();
		expect(ctx.flushPendingCommandOutput).not.toHaveBeenCalled();
	});

	it("preserves idle maintenance chrome on resubscription and releases it on disposal", () => {
		const ctx = createInteractiveModeContext({ viewSession: { isCompacting: true } });
		ctx.ensureWorkingRow();
		const controller = new EventController(ctx);

		controller.subscribeToAgent();
		expect(ctx.working).toBe("turn");

		controller.dispose();
		expect(ctx.working).toBeUndefined();
	});

	it("stops the viewed run's loader on disposal", async () => {
		const { ctx } = createContext();
		const controller = new EventController(ctx);
		await controller.handleEvent(AGENT_START);

		controller.dispose();

		expect(ctx.working).toBeUndefined();
	});

	for (const reset of ["resetTranscriptAnchors", "dispose"] as const) {
		it(`drops queued prior-view events after ${reset}`, async () => {
			const { ctx } = createContext();
			const controller = new EventController(ctx);
			const entered = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const handleEvent = vi
				.spyOn(controller, "handleEvent")
				.mockImplementationOnce(async () => {
					entered.resolve();
					await gate.promise;
				})
				.mockResolvedValue(undefined);
			const first = controller.dispatchSessionEvent(AGENT_START);
			await entered.promise;
			const stale = controller.dispatchSessionEvent(AGENT_END);

			controller[reset]();
			gate.resolve();
			await Promise.all([first, stale]);

			expect(handleEvent).toHaveBeenCalledTimes(1);
		});
	}

	it("does not let a deferred settle finish a newly-started run", async () => {
		const { ctx, streamState } = createContext();
		const controller = new EventController(ctx);
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		ctx.flushPendingModelSwitch = vi.fn(async () => {
			entered.resolve();
			await gate.promise;
		});
		await controller.handleEvent(AGENT_START);
		const finishing = controller.handleEvent(AGENT_END);
		await entered.promise;

		streamState.loopStreaming = true;
		await controller.handleEvent(AGENT_START);
		gate.resolve();
		await finishing;

		expect(ctx.working).toBe("turn");
		expect(ctx.flushPendingCommandOutput).not.toHaveBeenCalled();
		expect(terminalSession.notifyTerminal).not.toHaveBeenCalled();
	});
	it("flushes queued command panels at a pause", async () => {
		const { ctx } = createContext();
		const controller = new EventController(ctx);

		await controller.handleEvent(AGENT_START);
		// An async fan-out stops the loop without ending the run. Nothing streams
		// now, so any command issued mounts immediately — panels queued during the
		// loop have to mount too, or they render out of order at the run's end.
		await controller.handleEvent(agentPause(true));

		expect(ctx.flushPendingModelSwitch).toHaveBeenCalled();
		expect(ctx.flushPendingCommandOutput).toHaveBeenCalled();
	});
});
