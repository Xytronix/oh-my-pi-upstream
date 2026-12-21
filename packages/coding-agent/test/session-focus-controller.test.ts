import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import type {
	ExternalAgentControls,
	ExternalAgentViewEvent,
	WorkerViewCapabilities,
} from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	pickRecentFocusableAgentId,
	SessionFocusController,
} from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentLifecycleManager, type AgentReviver } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID, type AgentRef } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";

const SESSION_ID = "sess-main";

interface SessionStub {
	session: AgentSession;
	/** Emit an event through the listener captured by the last subscribe(). */
	emit: (event: unknown) => Promise<void>;
	unsubscribeCalls: () => number;
	setStreaming: (streaming: boolean) => void;
	/** Open (a start time) or close (`undefined`) the session's run. */
	setRunStartedAt: (startedAt: number | undefined) => void;
	/** Seed the steering/follow-up queue that getQueuedMessages() returns. */
	setQueue: (queue: { steering?: string[]; followUp?: string[] }) => void;
	prompts: Array<{ text: string; options?: { streamingBehavior?: "steer" | "followUp"; images?: ImageContent[] } }>;
	aborts: unknown[];
	setStreamMessage: (message: unknown) => void;
	resumeCalls: () => number;
	setToolUpdates: (updates: unknown[]) => void;
}

function makeSessionStub(
	opts: { isStreaming?: boolean; loopStreaming?: boolean; sessionId?: string } = {},
): SessionStub {
	let listener: ((event: AgentSessionEvent) => Promise<void> | void) | undefined;
	let unsubscribeCalls = 0;
	let queue: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };
	let toolUpdates: unknown[] = [];
	const prompts: SessionStub["prompts"] = [];
	const aborts: unknown[] = [];
	let resumeCalls = 0;
	const state: { streamMessage: unknown; isStreaming: boolean } = {
		streamMessage: null,
		isStreaming: opts.loopStreaming ?? opts.isStreaming ?? false,
	};
	const stub = {
		sessionId: "provider-session",
		isStreaming: opts.isStreaming ?? false,
		runStartedAt: undefined as number | undefined,
		agent: { state },
		messages: [] as AgentMessage[],
		sessionManager: { getSessionId: () => opts.sessionId ?? SESSION_ID, getEntries: () => [] },
		subscribe(fn: (event: AgentSessionEvent) => Promise<void> | void) {
			listener = fn;
			return () => {
				if (listener === fn) listener = undefined;
				unsubscribeCalls++;
			};
		},
		async settleInFlightMessagePersistence() {},
		activeToolExecutionUpdates: () => toolUpdates,
		getQueuedMessages: () => queue,
		async prompt(text: string, options?: SessionStub["prompts"][number]["options"]) {
			prompts.push({ text, options });
		},
		async resume() {
			resumeCalls++;
		},
		async abort(reason?: unknown) {
			aborts.push(reason);
		},
		async dispose() {
			stub.isStreaming = false;
			state.isStreaming = false;
			listener = undefined;
		},
	};
	return {
		session: stub as unknown as AgentSession,
		emit: async event => {
			if (!listener) throw new Error("no listener captured: subscribe() was never called");
			await listener(event as AgentSessionEvent);
		},
		unsubscribeCalls: () => unsubscribeCalls,
		setStreaming: streaming => {
			stub.isStreaming = streaming;
			state.isStreaming = streaming;
		},
		setRunStartedAt: startedAt => {
			stub.runStartedAt = startedAt;
		},
		setQueue: next => {
			queue = { steering: next.steering ?? [], followUp: next.followUp ?? [] };
		},
		prompts,
		aborts,
		resumeCalls: () => resumeCalls,
		setStreamMessage: message => {
			state.streamMessage = message;
		},
		setToolUpdates: updates => {
			toolUpdates = updates;
		},
	};
}

/** The composer surface the focus controller parks and restores drafts through. */
function makeComposer() {
	let text = "";
	return {
		pendingImages: [] as ImageContent[],
		pendingImageLinks: [] as (string | undefined)[],
		expandedText: () => text,
		text: () => text,
		setText(value: string) {
			text = value;
		},
		clearDraft(_options?: { recall?: boolean }) {
			text = "";
			this.pendingImages = [];
			this.pendingImageLinks = [];
		},
		setDraft(value: string, images?: readonly ImageContent[]) {
			text = value;
			this.pendingImages = images ? [...images] : [];
			this.pendingImageLinks = images ? images.map(() => undefined) : [];
		},
		relinkImages() {},
	};
}

interface Harness {
	ctx: InteractiveModeContext;
	controller: SessionFocusController;
	registry: AgentRegistry;
	main: SessionStub;
	composer: ReturnType<typeof makeComposer>;
	handledEvents: unknown[];
	/** Views the awaiting row was offered for, by `showAsyncWait()`. */
	asyncWaitShows: () => number;
	/** `retargetView(target, runOpen)` calls: the view activity seeded per focus change. */
	retargets: Array<[unknown, boolean]>;
	setSessionCalls: Array<[AgentSession, string | undefined]>;
	setWorkerCalls: AgentRef[];
	snapshots: unknown[][];
	errors: string[];
	ensureLiveCalls: string[];
	releaseCalls: Array<{ id: string; tombstone: boolean }>;
	reloadTodoSessions: AgentSession[];
	/** The steering queue the pending bar showed, per `updatePendingMessagesDisplay()` call. */
	pendingDisplays: string[][];
	/** Events the main session's extension runner received. */
	extensionEvents: unknown[];
	/** Call `listener` once on the next event the main session's extension runner receives. */
	onExtensionEvent(listener: () => void): void;
	counts: {
		clearTransientSessionUi: () => number;
		resetTranscriptAnchors: () => number;
		renderInitialMessages: () => number;
		mainUnsubscribe: () => number;
	};
}

function makeHarness(
	options: {
		renderInitialMessages?: () => void | Promise<void>;
		ensureLive?: (id: string) => Promise<AgentSession>;
		revive?: AgentReviver;
	} = {},
): Harness {
	const main = makeSessionStub();
	const extensionEvents: unknown[] = [];
	let extensionListener: (() => void) | undefined;
	Object.assign(main.session, {
		extensionRunner: {
			emit: async (event: unknown) => {
				extensionEvents.push(event);
				const listener = extensionListener;
				extensionListener = undefined;
				listener?.();
			},
		},
	});
	const handledEvents: unknown[] = [];
	const setSessionCalls: Array<[AgentSession, string | undefined]> = [];
	const setWorkerCalls: AgentRef[] = [];
	const snapshots: unknown[][] = [];
	const errors: string[] = [];
	const ensureLiveCalls: string[] = [];
	const releaseCalls: Array<{ id: string; tombstone: boolean }> = [];
	const reloadTodoSessions: AgentSession[] = [];
	const composer = makeComposer();
	const pendingDisplays: string[][] = [];
	let clearTransientSessionUi = 0;
	let resetTranscriptAnchors = 0;
	let renderInitialMessages = 0;
	let mainUnsubscribe = 0;
	let asyncWaitShows = 0;
	const retargets: Array<[unknown, boolean]> = [];

	const ctx = {
		session: main.session,
		get viewSession() {
			return controller.target ?? main.session;
		},
		get focusedWorker() {
			return controller.worker;
		},
		get focusedAgentId() {
			return controller.focusedAgentId;
		},
		composer,
		shell: { transcript: { abort() {}, stage() {}, commit() {}, handoff() {}, blocks: () => [] } },
		transcriptBlocks: new WeakMap(),
		pendingTools: new Map(),
		clearPendingExecRuns() {},
		compactionQueuedMessages: [],
		todoPhases: [] as TodoPhase[],
		setTodos(phases: TodoPhase[]) {
			ctx.todoPhases = phases;
		},
		initialChatRendered: false,
		unsubscribe: () => {
			mainUnsubscribe++;
		},
		eventController: {
			handleEvent: async (event: unknown) => {
				handledEvents.push(event);
			},
			resetTranscriptAnchors: () => {
				resetTranscriptAnchors++;
			},
			watchRequests() {},
			restorePendingReply() {},
			restorePendingToolResults() {},
			runSerialized: (run: () => Promise<void>) => run(),
			syncAssistantMessage: async (message: unknown) => {
				handledEvents.push({ syncAssistantMessage: message });
			},
			retargetView: (target: unknown, runOpen: boolean) => retargets.push([target, runOpen]),
			showAsyncWait() {
				asyncWaitShows++;
			},
			restoreAdvisorWait() {},
			compactionWorkingSpec: () => undefined,
			clearStaleAutoCompactionSpec() {},
			watchCompactionRows() {},
		},
		statusLine: {
			setSession: (session: AgentSession, focusedAgentId?: string) => {
				setSessionCalls.push([session, focusedAgentId]);
			},
			setWorker: (ref: AgentRef) => {
				setWorkerCalls.push(ref);
			},
			refresh() {},
		},
		hud: {
			status: { background: { inView: { set() {} } } },
			jobs: { inView: { set() {} } },
			tangents: { viewed: { set() {} } },
		},
		clearWorking: () => false,
		parkView() {},
		clearTransientSessionUi: () => {
			clearTransientSessionUi++;
		},
		renderInitialMessages: async () => {
			renderInitialMessages++;
			await options.renderInitialMessages?.();
		},
		renderSessionContext: (context: { messages: readonly unknown[] }) => {
			snapshots.push([...context.messages]);
		},
		reloadTodos: async (source?: AgentSession) => {
			reloadTodoSessions.push(source ?? main.session);
		},
		updatePendingMessagesDisplay: () => {
			pendingDisplays.push([...ctx.viewSession.getQueuedMessages().steering]);
		},
		updateEditorBorderColor() {},
		syncRetryHintRow() {},
		ensureWorkingRow() {},
		syncIdleMaintenanceView() {},
		showStatus() {},
		showError: (message: string) => {
			errors.push(message);
		},
		collabGuest: undefined,
	} as unknown as InteractiveModeContext;

	const registry = new AgentRegistry();
	const manager = new AgentLifecycleManager(registry);
	if (options.revive)
		manager.setPersistedSubagentReviverFactory(
			async () => options.revive,
			() => 0,
		);
	const lifecycle = {
		ensureLive: async (id: string) => {
			ensureLiveCalls.push(id);
			if (options.ensureLive) return options.ensureLive(id);
			return manager.ensureLive(id);
		},
		release: async (id: string, expected?: AgentRef, options?: { tombstone?: boolean }) => {
			releaseCalls.push({ id, tombstone: options?.tombstone === true });
			return manager.release(id, expected, options);
		},
	};
	const controller = new SessionFocusController(ctx, registry, () => lifecycle as unknown as AgentLifecycleManager);

	return {
		ctx,
		controller,
		registry,
		main,
		composer,
		handledEvents,
		asyncWaitShows: () => asyncWaitShows,
		retargets,
		setSessionCalls,
		setWorkerCalls,
		snapshots,
		errors,
		ensureLiveCalls,
		releaseCalls,
		reloadTodoSessions,
		pendingDisplays,
		extensionEvents,
		onExtensionEvent: listener => {
			extensionListener = listener;
		},
		counts: {
			clearTransientSessionUi: () => clearTransientSessionUi,
			resetTranscriptAnchors: () => resetTranscriptAnchors,
			renderInitialMessages: () => renderInitialMessages,
			mainUnsubscribe: () => mainUnsubscribe,
		},
	};
}

function registerSub(registry: AgentRegistry, id: string, session: AgentSession, parentId?: string) {
	return registry.register({ id, displayName: id, kind: "sub", parentId, session, status: "running" });
}

function registerExternal(
	registry: AgentRegistry,
	id: string,
	external: ExternalAgentControls,
	options: { parentId?: string; parentSessionId?: string; status?: AgentRef["status"] } = {},
) {
	return registry.register({
		id,
		displayName: id,
		kind: "external",
		parentId: options.parentId ?? MAIN_AGENT_ID,
		parentSessionId: options.parentSessionId ?? SESSION_ID,
		session: null,
		status: options.status ?? "running",
		execution: { backend: "supervisor", jobId: id, connection: "connected" },
		external,
	});
}

function chatCapabilities(overrides: Partial<WorkerViewCapabilities> = {}): WorkerViewCapabilities {
	const allowed = { available: true } as const;
	return Object.assign(
		{
			steer: allowed,
			followUp: allowed,
			interrupt: allowed,
			cancel: allowed,
			resume: { available: false, reason: "The worker is already live" },
			images: allowed,
		},
		overrides,
	);
}

function externalControls(overrides: Partial<ExternalAgentControls> = {}): ExternalAgentControls {
	return Object.assign(
		{
			capabilities: chatCapabilities(),
			messages: [] as AgentMessage[],
			subscribe: (listener: (update: ExternalAgentViewEvent) => void) => {
				listener({ type: "reset", messages: [], events: [] });
				return () => {};
			},
			readTranscript: async () => ({ text: "", newSize: 0 }),
			steer: async () => {},
			followUp: async () => {},
			resume: async () => "next",
			cancel: async () => {},
		},
		overrides,
	);
}

function userText(content: string): AgentMessage {
	return { role: "user", content, timestamp: 1 };
}

function toolUpdate(
	toolCallId: string,
	partialResult: unknown = null,
): Extract<AgentEvent, { type: "tool_execution_update" }> {
	return { type: "tool_execution_update", toolCallId, toolName: "bash", args: {}, partialResult };
}

function assistantUpdate(text: string): Extract<AgentEvent, { type: "message_update" }> {
	const message: Extract<AgentMessage, { role: "assistant" }> = {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "fixture-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
	};
	return {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "start", partial: message },
	};
}

function controllableExternal(initial: ExternalAgentViewEvent, overrides: Partial<ExternalAgentControls> = {}) {
	let retained: ((update: ExternalAgentViewEvent) => void) | undefined;
	const controls = externalControls({
		...overrides,
		subscribe(listener) {
			retained = listener;
			listener(initial);
			// Preserve the captured callback to simulate a delivery already in flight.
			return () => {};
		},
	});
	return {
		controls,
		emit: (update: ExternalAgentViewEvent) => {
			retained?.(update);
		},
	};
}

function writeTranscript(dir: string, text: string): string {
	const file = join(dir, "worker.jsonl");
	const header = { type: "session", version: 3, id: "worker", timestamp: "2026-07-30T01:13:37.835Z", cwd: "/tmp" };
	const message = {
		type: "message",
		id: "m1",
		parentId: null,
		timestamp: "2026-07-30T01:13:37.835Z",
		message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
	};
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	return file;
}

/** Settle the async unfocus chain (registry event → void detach → #attach). */
async function flushAsync(): Promise<void> {
	for (let i = 0; i < 5; i++) await Promise.resolve();
}

describe("SessionFocusController", () => {
	it("focusAgent retargets subscription, transcript anchors, and status line onto the worker session", async () => {
		const h = makeHarness();
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");

		expect(h.controller.focusedAgentId).toBe("Worker");
		expect(h.controller.worker?.backend).toBe("native");
		expect(h.controller.worker?.id).toBe("Worker");
		expect(h.controller.target).toBe(worker.session);
		expect(h.ensureLiveCalls).toEqual([]);
		expect(h.counts.mainUnsubscribe()).toBe(1);
		expect(h.counts.clearTransientSessionUi()).toBe(1);
		expect(h.counts.resetTranscriptAnchors()).toBe(1);
		expect(h.counts.renderInitialMessages()).toBe(1);
		expect(h.reloadTodoSessions).toEqual([worker.session]);
		expect(h.setSessionCalls).toEqual([[worker.session, "Worker"]]);

		const event = { type: "message_start", message: { role: "user" } };
		await worker.emit(event);
		expect(h.handledEvents).toEqual([event]);
	});

	it("returning to a main session whose run awaits outside work keeps it running, not idle", async () => {
		const h = makeHarness();
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Worker");
		h.handledEvents.length = 0;

		// Main's loop stopped but its run waits on a background job or child agent.
		h.main.setRunStartedAt(1);
		h.main.setStreaming(false);
		await h.controller.unfocus();

		// The worker's view activity is dropped, and main's open run counts from here.
		expect(h.retargets.at(-1)).toEqual([h.main.session, true]);
		expect(h.handledEvents).toContainEqual({ type: "agent_start" });
		expect(h.asyncWaitShows()).toBe(1);
	});

	it("re-attaching the main session refreshes the todo HUD so it can't freeze at the pre-focus snapshot (#9571)", async () => {
		// While a subagent is focused the main session's `todo` completions never
		// reach the HUD (the event subscription points at the subagent). Returning
		// to the main session rebuilds the transcript from committed messages but
		// must also reload the HUD, or it stays stuck on the pre-focus snapshot
		// (e.g. a `todo init` 0/N) while the transcript shows current progress.
		const h = makeHarness();
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");
		expect(h.reloadTodoSessions).toEqual([worker.session]);

		await h.controller.unfocus();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.worker).toBeUndefined();
		expect(h.setSessionCalls.at(-1)).toEqual([h.main.session, undefined]);
		expect(h.reloadTodoSessions).toEqual([worker.session, h.main.session]);
	});

	it("re-renders the pending steering block against the attached session's real queue on both focus directions (#11379)", async () => {
		// clearTransientSessionUi() clears the pending bar on every attach. The queue
		// survives, but nothing repainted it, so returning from a focused agent left the
		// steering block permanently blank. #attach() must refresh it from viewSession's
		// queue in both directions: the subagent's own queue on focus, main's on unfocus.
		const h = makeHarness();
		const worker = makeSessionStub();
		h.main.setQueue({ steering: ["main steer alpha"] });
		worker.setQueue({ steering: ["worker steer beta"] });
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");
		expect(h.pendingDisplays.at(-1)).toEqual(["worker steer beta"]);

		await h.controller.unfocus();
		expect(h.pendingDisplays.at(-1)).toEqual(["main steer alpha"]);
	});

	it("does not let a superseded focus attachment restore the worker todo HUD or pending tools after unfocusing", async () => {
		let releaseWorkerRender: (() => void) | undefined;
		let markWorkerRenderStarted: (() => void) | undefined;
		const workerRender = new Promise<void>(resolve => {
			releaseWorkerRender = resolve;
		});
		const workerRenderStarted = new Promise<void>(resolve => {
			markWorkerRenderStarted = resolve;
		});
		let renderCalls = 0;
		const h = makeHarness({
			renderInitialMessages: () => {
				renderCalls++;
				if (renderCalls !== 1) return;
				markWorkerRenderStarted?.();
				return workerRender;
			},
		});
		const worker = makeSessionStub();
		worker.setStreamMessage({ role: "assistant", content: "STALE_PARTIAL" });
		worker.setToolUpdates([{ type: "tool_execution_update", toolCallId: "stale-tool" }]);
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		const focus = h.controller.focusAgent("Worker");
		await workerRenderStarted;
		await h.controller.unfocus();
		expect(h.reloadTodoSessions).toEqual([h.main.session]);

		releaseWorkerRender?.();
		await focus;
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.setSessionCalls.at(-1)).toEqual([h.main.session, undefined]);
		expect(h.reloadTodoSessions).toEqual([h.main.session]);
		expect(JSON.stringify(h.handledEvents)).not.toContain("STALE_PARTIAL");
		expect(JSON.stringify(h.handledEvents)).not.toContain("stale-tool");
	});

	it("replays the live assistant partial and pending tool updates when attaching a streaming worker", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true });
		const partial = { role: "assistant", content: "LIVE_PARTIAL" };
		worker.setStreamMessage(partial);
		worker.setToolUpdates([{ type: "tool_execution_update", toolCallId: "live-tool" }]);
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");

		expect(h.handledEvents).toEqual([
			{ type: "agent_start" },
			{ type: "message_start", message: partial },
			{ syncAssistantMessage: partial },
			{ type: "tool_execution_update", toolCallId: "live-tool" },
		]);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("does not synthesize a live turn when a worker's prompt is only unwinding", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true, loopStreaming: false });
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");

		expect(h.handledEvents).toEqual([]);
		expect(h.controller.target).toBe(worker.session);
	});

	it("mid-turn attach synthesizes agent_start, and an orphaned assistant message_update gets a synthesized message_start", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true });
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await h.controller.focusAgent("Worker");
		expect(h.handledEvents).toEqual([{ type: "agent_start" }]);

		const message = { role: "assistant", content: "partial" };
		await worker.emit({ type: "message_update", message });
		expect(h.handledEvents.slice(1)).toEqual([
			{ type: "message_start", message },
			{ type: "message_update", message },
		]);

		// Guard fires once: subsequent updates pass through unsynthesized.
		await worker.emit({ type: "message_update", message });
		expect(h.handledEvents.slice(3)).toEqual([{ type: "message_update", message }]);
	});

	it("does not restart the next assistant when an older message end finishes rendering", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true });
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Worker");
		const endGate = Promise.withResolvers<void>();
		const endStarted = Promise.withResolvers<void>();
		const handleEvent = h.ctx.eventController.handleEvent.bind(h.ctx.eventController);
		h.ctx.eventController.handleEvent = async event => {
			await handleEvent(event);
			if (event.type === "message_end") {
				endStarted.resolve();
				await endGate.promise;
			}
		};
		const previous = { role: "assistant", content: "previous" };
		const next = { role: "assistant", content: "next" };
		await worker.emit({ type: "message_start", message: previous });
		const ending = worker.emit({ type: "message_end", message: previous });
		await endStarted.promise;
		await worker.emit({ type: "message_start", message: next });
		endGate.resolve();
		await ending;
		h.handledEvents.length = 0;
		const update = { type: "message_update", message: next };
		await worker.emit(update);
		expect(h.handledEvents).toEqual([update]);
	});

	it("focusParent walks parentId to a registered non-main agent, then re-attaches the main session", async () => {
		const h = makeHarness();
		const parent = makeSessionStub();
		const worker = makeSessionStub();
		registerSub(h.registry, "Parent", parent.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Worker", worker.session, "Parent");

		await h.controller.focusAgent("Worker");
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBe("Parent");
		expect(h.setSessionCalls).toEqual([
			[worker.session, "Worker"],
			[parent.session, "Parent"],
		]);

		// Parent's parent is Main → unfocus back to ctx.session.
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.setSessionCalls).toEqual([
			[worker.session, "Worker"],
			[parent.session, "Parent"],
			[h.main.session, undefined],
		]);
	});

	it("inspects an owned supervisor child and a native parent without reviving either", async () => {
		const h = makeHarness();
		const parent = makeSessionStub();
		const child = makeSessionStub();
		registerSub(h.registry, "Parent", parent.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Child", child.session, "Parent");
		const external = controllableExternal({
			type: "reset",
			messages: [userText("EXTERNAL_TRANSCRIPT")],
			events: [],
		});
		registerExternal(h.registry, "sub_child", external.controls, { parentId: "Child" });

		await h.controller.focusAgent("Child");
		expect(h.controller.worker?.backend).toBe("native");
		expect(h.controller.target).toBe(child.session);

		await h.controller.focusAgent("sub_child");
		expect(h.controller.focusedAgentId).toBe("sub_child");
		expect(h.controller.worker?.backend).toBe("supervisor");
		expect(h.controller.target).toBeUndefined();
		expect(JSON.stringify(h.snapshots)).toContain("EXTERNAL_TRANSCRIPT");
		expect(h.ensureLiveCalls).toEqual([]);

		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBe("Child");
		expect(h.controller.target).toBe(child.session);
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBe("Parent");
		await h.controller.focusParent();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.worker).toBeUndefined();
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("renders a parked transcript without activating its lifecycle", async () => {
		using temp = TempDir.createSync("@omp-focus-parked-");
		const file = writeTranscript(temp.path(), "PARKED_TRANSCRIPT_BODY");
		const h = makeHarness();
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});

		await h.controller.focusAgent("Parked");

		expect(h.controller.focusedAgentId).toBe("Parked");
		expect(h.controller.target).toBeUndefined();
		expect(h.controller.worker?.backend).toBe("native");
		expect(h.controller.worker?.capabilities.resume.available).toBe(true);
		expect(h.controller.worker?.capabilities.steer.available).toBe(true);
		expect(h.controller.worker?.capabilities.cancel.available).toBe(true);
		expect(h.controller.worker?.capabilities.interrupt).toEqual({
			available: false,
			reason: "The worker has no active native turn to interrupt",
		});
		expect(h.ensureLiveCalls).toEqual([]);
		expect(h.registry.get("Parked")?.status).toBe("parked");
		expect(h.registry.get("Parked")?.session).toBeNull();
		expect(JSON.stringify(h.snapshots)).toContain("PARKED_TRANSCRIPT_BODY");
		expect(h.counts.renderInitialMessages()).toBe(0);
		expect(h.setSessionCalls).toEqual([]);
		expect(h.setWorkerCalls.map(ref => ref.id)).toEqual(["Parked"]);
	});

	it("updates a parked inspection when its roster status changes and does not rebuild or revive", async () => {
		using temp = TempDir.createSync("@omp-focus-parked-status-");
		const file = writeTranscript(temp.path(), "PARKED_STATUS_BODY");
		const h = makeHarness();
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Parked");
		const snapshots = h.snapshots.length;

		h.registry.setStatus("Parked", "idle");
		await flushAsync();

		expect(h.controller.focusedAgentId).toBe("Parked");
		expect(h.controller.target).toBeUndefined();
		expect(h.snapshots.length).toBe(snapshots);
		expect(h.setWorkerCalls.at(-1)?.status).toBe("idle");
		expect(h.ensureLiveCalls).toEqual([]);
		expect(h.counts.renderInitialMessages()).toBe(0);
	});

	it("keeps parked history focused after its live session is detached", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true });
		worker.session.messages.push(userText("PARKED_WORKER_HISTORY"));
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Worker");
		h.ctx.setTodos([{ name: "Main", tasks: [{ content: "MAIN_TODO", status: "pending" }] }]);

		h.registry.detachSession("Worker");
		h.registry.setStatus("Worker", "parked");
		await flushAsync();

		expect(h.controller.focusedAgentId).toBe("Worker");
		expect(h.controller.target).toBeUndefined();
		expect(JSON.stringify(h.snapshots.at(-1))).toContain("PARKED_WORKER_HISTORY");
		expect(h.ctx.todoPhases.flatMap(phase => phase.tasks)).toEqual([]);
		expect(h.controller.worker?.capabilities.resume.available).toBe(true);
		expect(h.controller.worker?.capabilities.interrupt.available).toBe(false);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("returns to main when the focused worker is removed", async () => {
		const h = makeHarness();
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Worker");

		h.registry.unregister("Worker");
		await flushAsync();

		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.worker).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.setSessionCalls.at(-1)).toEqual([h.main.session, undefined]);
	});

	it("a viewed agent that ends returns to its live parent, else to the main session", async () => {
		const h = makeHarness();
		const parent = makeSessionStub();
		const worker = makeSessionStub();
		registerSub(h.registry, "Parent", parent.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Worker", worker.session, "Parent");
		/** Run `end` and wait for the view the controller returns to. */
		const ending = async (end: () => void) => {
			const returned = Promise.withResolvers<void>();
			h.onExtensionEvent(returned.resolve);
			end();
			await returned.promise;
		};

		await h.controller.focusAgent("Worker");
		// Its run handed its result over: it is done.
		await ending(() => h.registry.markResultAccepted("Worker"));
		expect(h.controller.focusedAgentId).toBe("Parent");
		expect(h.controller.target).toBe(parent.session);

		// Opened after it finished, a reply to the user's own message hands nothing over: the view stays.
		await h.controller.focusAgent("Worker");
		h.registry.setStatus("Worker", "running");
		h.registry.setStatus("Worker", "idle");
		await flushAsync();
		expect(h.controller.focusedAgentId).toBe("Worker");

		// A parked parent is not revived for it.
		await h.controller.unfocus();
		h.registry.setStatus("Parent", "parked");
		await h.controller.focusAgent("Worker");
		await ending(() => h.registry.unregister("Worker"));
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("a focus pending when the viewed agent ends lands after the return to its parent", async () => {
		using temp = TempDir.createSync("@omp-focus-pending-return-");
		const file = writeTranscript(temp.path(), "PENDING_PARKED_BODY");
		const h = makeHarness();
		const parent = makeSessionStub();
		const worker = makeSessionStub();
		registerSub(h.registry, "Parent", parent.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Worker", worker.session, "Parent");
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Worker");

		// The parked transcript read is still pending when the worker hands its result over.
		const pending = h.controller.focusAgent("Parked");
		h.registry.markResultAccepted("Worker");
		expect(h.controller.focusedAgentId).toBe("Parent");
		await pending;
		expect(h.controller.focusedAgentId).toBe("Parked");
		expect(JSON.stringify(h.snapshots.at(-1))).toContain("PENDING_PARKED_BODY");
	});

	it("reports each attached view change to the main session's extensions (#16546)", async () => {
		const h = makeHarness();
		const parent = makeSessionStub({ sessionId: "parent-session" });
		const worker = makeSessionStub({ sessionId: "worker-session" });
		registerSub(h.registry, "Parent", parent.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Worker", worker.session, "Parent");

		await h.controller.focusAgent("Worker");
		await h.controller.focusAgent("Worker");
		await h.controller.focusParent();
		await h.controller.unfocus();
		await h.controller.unfocus();
		await h.controller.focusAgent("Worker");
		// Parking keeps its history focused here, so leave the worker explicitly.
		await h.controller.unfocus();

		expect(h.extensionEvents).toEqual([
			{ type: "agent_view_changed", agentId: "Worker", previousAgentId: undefined, sessionId: "worker-session" },
			{ type: "agent_view_changed", agentId: "Parent", previousAgentId: "Worker", sessionId: "parent-session" },
			{ type: "agent_view_changed", agentId: undefined, previousAgentId: "Parent", sessionId: SESSION_ID },
			{ type: "agent_view_changed", agentId: "Worker", previousAgentId: undefined, sessionId: "worker-session" },
			{ type: "agent_view_changed", agentId: undefined, previousAgentId: "Worker", sessionId: SESSION_ID },
		]);
	});

	it("does not report a focus whose attachment fails (#16546)", async () => {
		const h = makeHarness({
			renderInitialMessages: () => {
				if (h.controller.focusedAgentId) throw new Error("replay failed");
			},
		});
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);

		await expect(h.controller.focusAgent("Worker")).rejects.toThrow("replay failed");
		expect(h.extensionEvents).toEqual([]);
	});

	it("does not open a parked worker when Esc wins the transcript read", async () => {
		using temp = TempDir.createSync("@omp-focus-esc-");
		const file = writeTranscript(temp.path(), "SHOULD_NOT_OPEN");
		const h = makeHarness();
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});

		const pending = h.controller.focusAgent("Parked");
		await h.controller.unfocus();
		await pending;

		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.snapshots).toEqual([]);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("drops a parked transcript read when the current view is reaffirmed", async () => {
		using temp = TempDir.createSync("@omp-focus-reaffirm-");
		const file = writeTranscript(temp.path(), "SHOULD_NOT_REPLACE");
		const h = makeHarness();
		const focused = makeSessionStub();
		registerSub(h.registry, "Focused", focused.session, MAIN_AGENT_ID);
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Focused");

		const pending = h.controller.focusAgent("Parked");
		await h.controller.focusAgent("Focused");
		await pending;

		expect(h.controller.focusedAgentId).toBe("Focused");
		expect(h.controller.target).toBe(focused.session);
		expect(JSON.stringify(h.snapshots)).not.toContain("SHOULD_NOT_REPLACE");
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("drops a parked transcript read when pending focus is invalidated", async () => {
		using temp = TempDir.createSync("@omp-focus-invalidate-");
		const file = writeTranscript(temp.path(), "SHOULD_NOT_LAND");
		const h = makeHarness();
		const focused = makeSessionStub();
		registerSub(h.registry, "Focused", focused.session, MAIN_AGENT_ID);
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Focused");

		const pending = h.controller.focusAgent("Parked");
		h.controller.invalidatePendingFocus();
		await pending;

		expect(h.controller.focusedAgentId).toBe("Focused");
		expect(h.controller.target).toBe(focused.session);
		expect(h.snapshots).toEqual([]);
	});

	it("renders a parked transcript once when inspect is repeated before the read finishes", async () => {
		using temp = TempDir.createSync("@omp-focus-once-");
		const file = writeTranscript(temp.path(), "ONCE_BODY");
		const h = makeHarness();
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});

		const first = h.controller.focusAgent("Parked");
		const second = h.controller.focusAgent("Parked");
		await first;
		await second;

		expect(h.controller.focusedAgentId).toBe("Parked");
		expect(h.snapshots).toHaveLength(1);
		expect(JSON.stringify(h.snapshots[0])).toContain("ONCE_BODY");
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("does not replace the current view when a parked transcript cannot be read", async () => {
		using temp = TempDir.createSync("@omp-focus-missing-");
		const h = makeHarness();
		const live = makeSessionStub();
		registerSub(h.registry, "Live", live.session, MAIN_AGENT_ID);
		h.registry.register({
			id: "Missing",
			displayName: "Missing",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: join(temp.path(), "missing.jsonl"),
			status: "parked",
		});
		await h.controller.focusAgent("Live");
		h.composer.setDraft("live draft");

		await expect(h.controller.focusAgent("Missing")).rejects.toThrow();

		expect(h.controller.focusedAgentId).toBe("Live");
		expect(h.controller.target).toBe(live.session);
		expect(h.composer.expandedText()).toBe("live draft");
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("does not open a parked worker when dispose wins the transcript read", async () => {
		using temp = TempDir.createSync("@omp-focus-dispose-read-");
		const file = writeTranscript(temp.path(), "DISPOSE_DURING_READ");
		const h = makeHarness();
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});

		const pending = h.controller.focusAgent("Parked");
		h.controller.dispose();
		await pending;

		expect(h.controller.worker).toBeUndefined();
		expect(h.snapshots).toEqual([]);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("drops a superseded attachment once the newer request attaches", async () => {
		const { promise: renderGate, resolve: releaseRender } = Promise.withResolvers<void>();
		let renderCalls = 0;
		const h = makeHarness({
			renderInitialMessages: () => {
				renderCalls++;
				return renderGate;
			},
		});
		const slowA = makeSessionStub();
		const slowB = makeSessionStub();
		registerSub(h.registry, "A", slowA.session);
		registerSub(h.registry, "B", slowB.session);

		const focusA = h.controller.focusAgent("A");
		for (let i = 0; i < 50 && renderCalls === 0; i++) await Promise.resolve();
		expect(renderCalls).toBe(1);

		const focusB = h.controller.focusAgent("B");
		for (let i = 0; i < 50 && renderCalls < 2; i++) await Promise.resolve();
		releaseRender();
		await focusA;
		await focusB;

		expect(h.controller.focusedAgentId).toBe("B");
		expect(h.controller.target).toBe(slowB.session);
		expect(h.reloadTodoSessions).toEqual([slowB.session]);
	});

	it("drops a running attachment on dispose", async () => {
		const { promise: renderGate, resolve: releaseRender } = Promise.withResolvers<void>();
		let renderCalls = 0;
		const h = makeHarness({
			renderInitialMessages: () => {
				renderCalls++;
				return renderGate;
			},
		});
		const slow = makeSessionStub();
		registerSub(h.registry, "A", slow.session);

		const focusA = h.controller.focusAgent("A");
		for (let i = 0; i < 50 && renderCalls === 0; i++) await Promise.resolve();
		expect(renderCalls).toBe(1);

		h.controller.dispose();
		releaseRender();
		await focusA;
		expect(h.reloadTodoSessions).toEqual([]);
		expect(h.controller.worker).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.ctx.unsubscribe).toBeUndefined();
	});

	it("does not orphan an in-flight attach when the same session is focused again", async () => {
		const renderStarted = Promise.withResolvers<void>();
		const { promise: renderGate, resolve: releaseRender } = Promise.withResolvers<void>();
		const h = makeHarness({
			renderInitialMessages: () => {
				renderStarted.resolve();
				return renderGate;
			},
		});
		const worker = makeSessionStub();
		worker.setQueue({ steering: ["queued worker input"] });
		registerSub(h.registry, "Worker", worker.session);

		const first = h.controller.focusAgent("Worker");
		await renderStarted.promise;
		const second = h.controller.focusAgent("Worker");
		releaseRender();
		await first;
		await second;

		expect(h.controller.focusedAgentId).toBe("Worker");
		expect(h.controller.target).toBe(worker.session);
		expect(h.counts.renderInitialMessages()).toBe(1);
		expect(h.pendingDisplays.at(-1)).toContain("queued worker input");
	});

	it("reports attachment failure to a repeated same-session focus request", async () => {
		const renderStarted = Promise.withResolvers<void>();
		const renderGate = Promise.withResolvers<void>();
		const failure = new Error("worker replay failed");
		let firstReplay = true;
		const h = makeHarness({
			renderInitialMessages: async () => {
				if (!firstReplay) return;
				firstReplay = false;
				renderStarted.resolve();
				await renderGate.promise;
				throw failure;
			},
		});
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		const first = h.controller.focusAgent("Worker");
		await renderStarted.promise;
		const second = h.controller.focusAgent("Worker").then(
			() => undefined,
			error => error,
		);
		await flushAsync();
		renderGate.resolve();
		await first;
		expect(await second).toBe(failure);
		expect(h.controller.focusedAgentId).toBeUndefined();
	});

	it("retries the same worker after an attachment failure", async () => {
		let failReplay = true;
		const h = makeHarness({
			renderInitialMessages: () => {
				if (failReplay) {
					failReplay = false;
					throw new Error("replay failed");
				}
			},
		});
		h.main.setQueue({ steering: ["main input after recovery"] });
		const worker = makeSessionStub();
		worker.setQueue({ steering: ["worker input after retry"] });
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await expect(h.controller.focusAgent("Worker")).rejects.toThrow("replay failed");
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.pendingDisplays.at(-1)).toContain("main input after recovery");
		const mainEvent = {
			type: "message_start",
			message: { role: "user", content: "MAIN_AFTER_FAILURE", timestamp: 1 },
		};
		await h.main.emit(mainEvent);
		expect(h.handledEvents).toContainEqual(mainEvent);
		await h.controller.focusAgent("Worker");
		expect(h.pendingDisplays.at(-1)).toContain("worker input after retry");
		expect(h.controller.target).toBe(worker.session);
	});

	it("does not clear a newer focused view when an older attachment fails", async () => {
		const replayStarted = Promise.withResolvers<void>();
		const oldReplay = Promise.withResolvers<void>();
		let firstReplay = true;
		const h = makeHarness({
			renderInitialMessages: () => {
				if (!firstReplay) return;
				firstReplay = false;
				replayStarted.resolve();
				return oldReplay.promise;
			},
		});
		const first = makeSessionStub();
		const second = makeSessionStub();
		second.setQueue({ steering: ["newer worker input"] });
		registerSub(h.registry, "First", first.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Second", second.session, MAIN_AGENT_ID);
		const oldFocus = h.controller.focusAgent("First");
		await replayStarted.promise;
		await h.controller.focusAgent("Second");
		oldReplay.reject(new Error("old replay failed"));
		await oldFocus;
		expect(h.controller.target).toBe(second.session);
		expect(h.pendingDisplays.at(-1)).toContain("newer worker input");
	});

	it("retains main event delivery if its recovery replay also fails", async () => {
		const workerFailure = new Error("worker replay failed");
		const mainFailure = new Error("main replay failed");
		let firstReplay = true;
		const h = makeHarness({
			renderInitialMessages: () => {
				if (firstReplay) {
					firstReplay = false;
					throw workerFailure;
				}
				throw mainFailure;
			},
		});
		const worker = makeSessionStub();
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		const failure = await h.controller.focusAgent("Worker").catch((error: unknown) => error);
		if (!(failure instanceof AggregateError)) throw new Error("Expected both attachment errors");
		expect(failure.errors).toEqual([workerFailure, mainFailure]);
		const mainEvent = {
			type: "message_start",
			message: { role: "user", content: "MAIN_AFTER_DOUBLE_FAILURE", timestamp: 1 },
		};
		await h.main.emit(mainEvent);
		expect(h.handledEvents).toContainEqual(mainEvent);
		expect(h.controller.focusedAgentId).toBeUndefined();
	});

	it("does not overwrite a newer focus while recovering the main attachment", async () => {
		const recoveryStarted = Promise.withResolvers<void>();
		const recoveryReplay = Promise.withResolvers<void>();
		let replay = 0;
		const h = makeHarness({
			renderInitialMessages: () => {
				replay++;
				if (replay === 1) throw new Error("worker replay failed");
				if (replay === 2) {
					recoveryStarted.resolve();
					return recoveryReplay.promise;
				}
			},
		});
		const first = makeSessionStub();
		const newer = makeSessionStub();
		newer.setQueue({ steering: ["newer view stays active"] });
		registerSub(h.registry, "First", first.session, MAIN_AGENT_ID);
		registerSub(h.registry, "Newer", newer.session, MAIN_AGENT_ID);
		const firstFocus = h.controller.focusAgent("First");
		await Promise.race([recoveryStarted.promise, firstFocus]);
		await h.controller.focusAgent("Newer");
		recoveryReplay.resolve();
		await firstFocus;
		expect(h.controller.target).toBe(newer.session);
		expect(h.pendingDisplays.at(-1)).toContain("newer view stays active");
	});

	it("steers a parked native worker only when asked, and leaves the view alone if the user has returned to main", async () => {
		using temp = TempDir.createSync("@omp-focus-explicit-");
		const file = writeTranscript(temp.path(), "PARKED_BEFORE_SUBMIT");
		const revived = makeSessionStub();
		let releaseRevival: ((session: AgentSession) => void) | undefined;
		const revival = new Promise<AgentSession>(resolve => {
			releaseRevival = resolve;
		});
		const h = makeHarness({ revive: async () => revival });
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Parked");
		expect(h.ensureLiveCalls).toEqual([]);
		const worker = h.controller.worker;
		if (!worker) throw new Error("expected a parked worker view");

		const submitting = worker.prompt("continue", { streamingBehavior: "steer" });
		await h.controller.unfocus();
		releaseRevival?.(revived.session);
		await submitting;

		expect(h.ensureLiveCalls).toEqual(["Parked"]);
		expect(revived.prompts).toEqual([{ text: "continue", options: { streamingBehavior: "steer" } }]);
		expect(h.controller.focusedAgentId).toBeUndefined();
		expect(h.controller.target).toBeUndefined();
		expect(h.reloadTodoSessions).not.toContain(revived.session);
	});

	it("rejects a parked send when its ref is replaced instead of revived", async () => {
		using temp = TempDir.createSync("@omp-focus-replaced-revival-");
		const file = writeTranscript(temp.path(), "ORIGINAL_PARKED");
		const revived = makeSessionStub();
		const replacement = makeSessionStub();
		const started = Promise.withResolvers<void>();
		const revival = Promise.withResolvers<AgentSession>();
		const h = makeHarness({
			revive: async () => {
				started.resolve();
				return revival.promise;
			},
		});
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Parked");
		const worker = h.controller.worker;
		if (!worker) throw new Error("expected the original parked worker view");
		const submitting = worker.prompt("must not reach a replacement", { streamingBehavior: "steer" });
		await started.promise;
		h.registry.register({
			id: "Parked",
			displayName: "Replacement",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: replacement.session,
			sessionFile: file,
			status: "idle",
		});
		revival.resolve(revived.session);
		await expect(submitting).rejects.toThrow("replaced or became terminal");
		expect(worker.capabilities.steer.available).toBe(false);
		expect(h.controller.worker).toBe(worker);
		expect(h.controller.target).toBeUndefined();
		expect(revived.prompts).toEqual([]);
		expect(replacement.prompts).toEqual([]);
		expect(h.reloadTodoSessions).not.toContain(replacement.session);
	});

	it("uses native resume for . and c after attaching live or parked workers, without a synthetic prompt", async () => {
		using temp = TempDir.createSync("@omp-focus-native-continue-");
		for (const parked of [false, true]) {
			for (const shortcut of [".", "c"]) {
				const native = makeSessionStub();
				const h = makeHarness({
					ensureLive: async id => {
						h.registry.attachSession(id, native.session);
						h.registry.setStatus(id, "idle");
						return native.session;
					},
				});
				h.registry.register({
					id: "Worker",
					displayName: "Worker",
					kind: "sub",
					parentId: MAIN_AGENT_ID,
					session: parked ? null : native.session,
					sessionFile: parked ? writeTranscript(temp.path(), `PARKED_${shortcut}`) : undefined,
					status: parked ? "parked" : "idle",
				});
				await h.controller.focusAgent("Worker");
				await h.controller.worker?.prompt(shortcut, { streamingBehavior: "steer", continueTurn: true });
				expect(native.resumeCalls()).toBe(1);
				expect(native.prompts).toEqual([]);
				expect(h.main.resumeCalls()).toBe(0);
				expect(h.controller.target).toBe(native.session);
				expect(h.ensureLiveCalls).toEqual(["Worker"]);
			}
		}
	});

	it("resumes a parked native worker without sending text, and a live worker refuses resume", async () => {
		using temp = TempDir.createSync("@omp-focus-resume-");
		const file = writeTranscript(temp.path(), "RESUME_BODY");
		const revived = makeSessionStub();
		const h = makeHarness({
			ensureLive: async id => {
				h.registry.attachSession(id, revived.session);
				h.registry.setStatus(id, "idle");
				return revived.session;
			},
		});
		h.registry.register({
			id: "Parked",
			displayName: "Parked",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
		});
		await h.controller.focusAgent("Parked");
		const parked = h.controller.worker;
		if (!parked) throw new Error("expected a parked worker view");

		await expect(parked.resume()).resolves.toBe("Parked");
		expect(revived.prompts).toEqual([]);
		expect(h.controller.target).toBe(revived.session);
		expect(h.ensureLiveCalls).toEqual(["Parked"]);

		const live = makeSessionStub();
		registerSub(h.registry, "Live", live.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Live");
		await expect(h.controller.worker?.resume()).rejects.toThrow("The worker is already live");
		expect(live.prompts).toEqual([]);
		expect(h.ensureLiveCalls).toEqual(["Parked"]);
	});

	it("keeps advisors read-only and reopens killed native history only for an explicit message", async () => {
		using temp = TempDir.createSync("@omp-focus-readonly-");
		const file = writeTranscript(temp.path(), "ADVISOR_BODY");
		const revived = makeSessionStub();
		const replayStarted = Promise.withResolvers<void>();
		const replay = Promise.withResolvers<void>();
		const h = makeHarness({
			revive: async () => revived.session,
			renderInitialMessages: () => {
				if (h.controller.target === revived.session) {
					replayStarted.resolve();
					return replay.promise;
				}
			},
		});
		h.registry.register({
			id: "Advisor",
			displayName: "Advisor",
			kind: "advisor",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "idle",
		});
		await h.controller.focusAgent("Advisor");
		expect(JSON.stringify(h.snapshots)).toContain("ADVISOR_BODY");
		await expect(h.controller.worker?.prompt("hello", { streamingBehavior: "steer" })).rejects.toThrow(
			"This transcript is read-only",
		);
		await expect(h.controller.worker?.cancel()).rejects.toThrow("This transcript is read-only");
		await expect(h.controller.worker?.resume()).rejects.toThrow("This transcript is read-only");

		const abortedFile = writeTranscript(temp.path(), "ABORTED_BODY");
		const killed = h.registry.register({
			id: "Aborted",
			displayName: "Aborted",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: abortedFile,
			status: "aborted",
		});
		await h.controller.focusAgent("Aborted");
		expect(h.controller.target).toBeUndefined();
		expect(JSON.stringify(h.snapshots.at(-1))).toContain("ABORTED_BODY");
		expect(h.registry.get("Aborted")).toBe(killed);
		expect(killed.status).toBe("aborted");
		expect(h.ensureLiveCalls).toEqual([]);
		const worker = h.controller.worker;
		if (!worker) throw new Error("expected a killed worker view");
		expect(worker.capabilities.steer.available).toBe(true);
		expect(worker.capabilities.followUp.available).toBe(true);
		expect(worker.capabilities.resume.available).toBe(true);
		expect(worker.capabilities.interrupt.available).toBe(false);
		await expect(worker.cancel()).rejects.toThrow("The worker is already terminated");
		const submitting = worker.prompt("hello", { streamingBehavior: "followUp" });
		try {
			await replayStarted.promise;
			expect(h.registry.get("Aborted")).not.toBe(killed);
			expect(h.registry.get("Aborted")?.status).toBe("idle");
			expect(killed.status).toBe("aborted");
			expect(h.controller.worker).not.toBe(worker);
			expect(revived.prompts).toEqual([]);
		} finally {
			replay.resolve();
		}
		await submitting;
		expect(h.controller.target).toBe(revived.session);
		expect(h.controller.worker?.capabilities.resume.available).toBe(false);
		expect(revived.prompts).toEqual([{ text: "hello", options: { streamingBehavior: "followUp" } }]);
		expect(h.ensureLiveCalls).toEqual(["Aborted"]);
		expect(h.errors).toEqual([]);
	});

	it("keeps a read-only native scout steerable, resumable, and terminable", async () => {
		using temp = TempDir.createSync("@omp-focus-readonly-scout-");
		const file = writeTranscript(temp.path(), "READONLY_SCOUT");
		const revived = makeSessionStub();
		const resumedScout = makeSessionStub();
		const h = makeHarness({
			revive: async ref => (ref.id === "Scout" ? resumedScout.session : revived.session),
		});
		const scout = makeSessionStub({ isStreaming: true });
		h.registry.register({
			id: "Scout",
			displayName: "Scout",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: scout.session,
			sessionFile: file,
			status: "running",
			history: { readOnly: true },
		});
		await h.controller.focusAgent("Scout");
		expect(h.ensureLiveCalls).toEqual([]);
		const view = h.controller.worker;
		if (!view) throw new Error("expected a scout worker view");
		expect(view.capabilities.steer.available).toBe(true);
		expect(view.capabilities.followUp.available).toBe(true);
		expect(view.capabilities.cancel.available).toBe(true);
		expect(view.capabilities.interrupt.available).toBe(true);
		expect(view.capabilities.resume.available).toBe(false);

		await view.prompt("keep going", { streamingBehavior: "steer" });
		expect(scout.prompts).toEqual([{ text: "keep going", options: { streamingBehavior: "steer" } }]);
		expect(h.ensureLiveCalls).toEqual(["Scout"]);
		await view.cancel();
		expect(h.registry.get("Scout")?.status).toBe("aborted");
		expect(h.registry.get("Scout")?.session).toBeNull();
		expect(h.controller.worker?.capabilities.steer.available).toBe(true);
		expect(h.controller.worker?.capabilities.resume.available).toBe(true);
		expect(h.controller.worker?.capabilities.cancel.available).toBe(false);
		expect(scout.aborts).toEqual([{ reason: "Interrupted by user" }]);
		expect(h.releaseCalls).toEqual([{ id: "Scout", tombstone: true }]);
		expect(h.ensureLiveCalls).toEqual(["Scout"]);
		await expect(view.resume()).resolves.toBe("Scout");
		expect(h.controller.target).toBe(resumedScout.session);
		expect(h.controller.worker).not.toBe(view);
		expect(resumedScout.prompts).toEqual([]);
		expect(h.ensureLiveCalls).toEqual(["Scout", "Scout"]);

		h.registry.register({
			id: "ParkedScout",
			displayName: "ParkedScout",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: file,
			status: "parked",
			history: { readOnly: true },
		});
		await h.controller.focusAgent("ParkedScout");
		expect(JSON.stringify(h.snapshots)).toContain("READONLY_SCOUT");
		expect(h.ensureLiveCalls).toEqual(["Scout", "Scout"]);
		const parked = h.controller.worker;
		if (!parked) throw new Error("expected a parked scout view");
		expect(parked.capabilities.resume.available).toBe(true);
		expect(parked.capabilities.cancel.available).toBe(true);
		expect(parked.capabilities.steer.available).toBe(true);
		await expect(parked.resume()).resolves.toBe("ParkedScout");
		expect(revived.prompts).toEqual([]);
		expect(h.controller.target).toBe(revived.session);
		expect(h.ensureLiveCalls).toEqual(["Scout", "Scout", "ParkedScout"]);
		expect(h.releaseCalls).toEqual([{ id: "Scout", tombstone: true }]);
	});

	it("rejects a foreign supervisor child and a child with no controls before subscribing", async () => {
		const h = makeHarness();
		let subscriptions = 0;
		const foreign = externalControls({
			subscribe: () => {
				subscriptions++;
				return () => {};
			},
		});
		registerExternal(h.registry, "sub_foreign", foreign, { parentSessionId: "other-session" });
		await expect(h.controller.focusAgent("sub_foreign")).rejects.toThrow("another session");
		expect(subscriptions).toBe(0);
		expect(h.controller.focusedAgentId).toBeUndefined();

		h.registry.register({
			id: "sub_bare",
			displayName: "sub_bare",
			kind: "external",
			parentId: MAIN_AGENT_ID,
			parentSessionId: SESSION_ID,
			session: null,
			status: "running",
			execution: { backend: "supervisor", jobId: "sub_bare" },
		});
		await expect(h.controller.focusAgent("sub_bare")).rejects.toThrow(
			"Supervisor transcript controls are unavailable",
		);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("rejects collab viewing, a missing worker, and a parked worker with no transcript", async () => {
		const h = makeHarness();
		const selected = makeSessionStub();
		registerSub(h.registry, "Selected", selected.session);
		await h.controller.focusAgent("Selected");
		const snapshots = [...h.snapshots];
		(h.ctx as { collabGuest?: object }).collabGuest = {};
		await expect(h.controller.focusAgent("Worker")).rejects.toThrow(
			"Viewing agents is unavailable in a collab session.",
		);
		(h.ctx as { collabGuest?: object }).collabGuest = undefined;
		expect(h.controller.focusedAgentId).toBe("Selected");
		expect(h.controller.target).toBe(selected.session);

		await expect(h.controller.focusAgent("Missing")).rejects.toThrow("Agent Missing is no longer available");
		expect(h.controller.focusedAgentId).toBe("Selected");
		expect(h.controller.target).toBe(selected.session);
		h.registry.register({
			id: "Empty",
			displayName: "Empty",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: null,
			sessionFile: null,
			status: "parked",
		});
		await expect(h.controller.focusAgent("Empty")).rejects.toThrow("Agent Empty has no transcript");
		expect(h.controller.focusedAgentId).toBe("Selected");
		expect(h.controller.target).toBe(selected.session);
		expect(h.snapshots).toEqual(snapshots);
		expect(h.ensureLiveCalls).toEqual([]);
	});

	it("follows native capability changes for follow-up, interrupt, cancel, and images", async () => {
		const h = makeHarness();
		const worker = makeSessionStub({ isStreaming: true });
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		registerSub(h.registry, "Worker", worker.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("Worker");
		const view = h.controller.worker;
		if (!view) throw new Error("expected a native worker view");

		expect(view.isStreaming).toBe(true);
		expect(view.capabilities.interrupt.available).toBe(true);
		expect(view.capabilities.cancel.available).toBe(true);
		await view.prompt("later", { streamingBehavior: "followUp" });
		await view.prompt("see", { streamingBehavior: "steer", images: [image] });
		await view.interrupt();
		expect(worker.prompts).toEqual([
			{ text: "later", options: { streamingBehavior: "followUp" } },
			{ text: "see", options: { streamingBehavior: "steer", images: [image] } },
		]);
		expect(worker.aborts).toEqual([{ reason: "Interrupted by user" }]);
		expect(h.releaseCalls).toEqual([]);

		worker.setStreaming(false);
		h.registry.setStatus("Worker", "idle");
		expect(view.isStreaming).toBe(false);
		expect(view.capabilities.interrupt).toEqual({
			available: false,
			reason: "The worker has no active native turn to interrupt",
		});
		expect(view.capabilities.cancel.available).toBe(true);
		expect(view.capabilities.resume).toEqual({ available: false, reason: "The worker is already live" });
		await expect(view.interrupt()).rejects.toThrow("The worker has no active native turn to interrupt");
		await expect(view.resume()).rejects.toThrow("The worker is already live");
		expect(worker.aborts).toHaveLength(1);

		await view.cancel();
		expect(worker.aborts).toHaveLength(1);
		expect(h.releaseCalls).toEqual([{ id: "Worker", tombstone: true }]);
	});

	it("routes supervisor steer, follow-up, cancel, resume, and image denial through the live capability", async () => {
		const h = makeHarness();
		const steers: string[] = [];
		const followUps: string[] = [];
		const cancels: string[] = [];
		const resumes: Array<string | undefined> = [];
		const capabilities = chatCapabilities({
			images: { available: false, reason: "This supervisor worker cannot take images" },
			resume: { available: true },
		});
		const image: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
		registerExternal(
			h.registry,
			"sub_owned",
			externalControls({
				capabilities,
				steer: async text => {
					steers.push(text);
				},
				followUp: async text => {
					followUps.push(text);
				},
				cancel: async () => {
					cancels.push("cancel");
				},
				resume: async text => {
					resumes.push(text);
					return "sub_next";
				},
			}),
		);
		await h.controller.focusAgent("sub_owned");
		const view = h.controller.worker;
		if (!view) throw new Error("expected a supervisor worker view");
		expect(view.backend).toBe("supervisor");
		expect(view.isStreaming).toBe(true);

		await expect(view.prompt("look", { streamingBehavior: "steer", images: [image] })).rejects.toThrow(
			"This supervisor worker cannot take images",
		);
		expect(steers).toEqual([]);
		await view.prompt("text only", { streamingBehavior: "steer" });
		await view.prompt("after", { streamingBehavior: "followUp" });
		await view.cancel();
		await expect(view.resume("again")).resolves.toBe("sub_next");
		await expect(view.interrupt()).rejects.toThrow("This worker cannot interrupt an individual turn");
		expect(steers).toEqual(["text only"]);
		expect(followUps).toEqual(["after"]);
		expect(cancels).toEqual(["cancel"]);
		expect(resumes).toEqual(["again"]);
		expect(h.releaseCalls).toEqual([]);
		expect(h.ensureLiveCalls).toEqual([]);

		capabilities.followUp = { available: false, reason: "Follow-up is closed" };
		capabilities.cancel = { available: false, reason: "The worker is not running" };
		capabilities.interrupt = { available: false, reason: "Interrupt is closed" };
		await expect(view.prompt("nope", { streamingBehavior: "followUp" })).rejects.toThrow("Follow-up is closed");
		await expect(view.cancel()).rejects.toThrow("The worker is not running");
		await expect(view.interrupt()).rejects.toThrow("Interrupt is closed");
		expect(followUps).toEqual(["after"]);
		expect(cancels).toEqual(["cancel"]);
	});

	it("drops superseded tool progress when a reset overtakes an in-flight attachment", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const h = makeHarness();
		let staleTools = 0;
		h.ctx.eventController.handleEvent = async event => {
			h.handledEvents.push(event);
			const toolCallId = (event as { toolCallId?: string }).toolCallId;
			if (toolCallId === "stale-tool") {
				staleTools++;
				if (staleTools === 1) {
					started.resolve();
					await release.promise;
				}
			}
		};
		const external = controllableExternal({
			type: "reset",
			messages: [userText("SNAPSHOT_A")],
			events: [toolUpdate("stale-tool", true), toolUpdate("stale-tool", false)],
		});
		registerExternal(h.registry, "sub_live", external.controls);

		const focusing = h.controller.focusAgent("sub_live");
		await started.promise;
		external.emit({
			type: "reset",
			messages: [userText("SNAPSHOT_B")],
			events: [toolUpdate("fresh-tool")],
		});
		release.resolve();
		await focusing;
		await flushAsync();

		expect(h.snapshots).toHaveLength(2);
		expect(JSON.stringify(h.snapshots[0])).toContain("SNAPSHOT_A");
		expect(JSON.stringify(h.snapshots[1])).toContain("SNAPSHOT_B");
		expect(h.handledEvents).toEqual([toolUpdate("stale-tool", true), toolUpdate("fresh-tool")]);
	});

	it("ignores a late external event after the view has moved on", async () => {
		const h = makeHarness();
		const external = controllableExternal({
			type: "reset",
			messages: [userText("EXTERNAL_OPEN")],
			events: [toolUpdate("open-tool")],
		});
		registerExternal(h.registry, "sub_live", external.controls);
		const other = makeSessionStub();
		registerSub(h.registry, "Other", other.session, MAIN_AGENT_ID);
		await h.controller.focusAgent("sub_live");
		expect(h.handledEvents).toEqual([toolUpdate("open-tool")]);

		await h.controller.focusAgent("Other");
		h.handledEvents.length = 0;
		external.emit({ type: "event", event: assistantUpdate("LATE_EXTERNAL") });
		await flushAsync();

		expect(h.controller.focusedAgentId).toBe("Other");
		expect(h.controller.target).toBe(other.session);
		expect(JSON.stringify(h.handledEvents)).not.toContain("LATE_EXTERNAL");
	});

	it("reports an external transcript error without leaving the worker", async () => {
		const h = makeHarness();
		h.ctx.eventController.handleEvent = async () => {
			throw new Error("tool render failed");
		};
		registerExternal(
			h.registry,
			"sub_live",
			externalControls({
				subscribe: listener => {
					listener({
						type: "reset",
						messages: [userText("still viewing")],
						events: [toolUpdate("broken")],
					});
					return () => {};
				},
			}),
		);

		await h.controller.focusAgent("sub_live");

		expect(h.errors).toEqual(["tool render failed"]);
		expect(h.controller.focusedAgentId).toBe("sub_live");
		expect(h.controller.worker?.backend).toBe("supervisor");
	});

	it("refreshes an external inspection in place and ignores a duplicate inspect", async () => {
		let subscribes = 0;
		const h = makeHarness();
		registerExternal(
			h.registry,
			"sub_ext",
			externalControls({
				subscribe(listener) {
					subscribes++;
					listener({ type: "reset", messages: [userText(`pass ${subscribes}`)], events: [] });
					return () => {};
				},
			}),
		);

		await h.controller.focusAgent("sub_ext");
		await h.controller.focusAgent("sub_ext");
		expect(subscribes).toBe(1);
		await h.controller.focusAgent("sub_ext", { refresh: true });

		expect(subscribes).toBe(2);
		expect(JSON.stringify(h.snapshots.at(-1))).toContain("pass 2");
		expect(h.controller.focusedAgentId).toBe("sub_ext");
	});

	it("preserves newer drafts and image identities when a failed send returns after navigation", async () => {
		const h = makeHarness();
		registerSub(h.registry, "Worker", makeSessionStub().session, MAIN_AGENT_ID);
		const failedImage: ImageContent = { type: "image", mimeType: "image/png", data: "ZmFpbGVk" };
		const newerImage: ImageContent = { type: "image", mimeType: "image/png", data: "bmV3ZXI=" };
		h.composer.setDraft("main draft");
		await h.controller.focusAgent("Worker");
		h.composer.setDraft("newer [Image #1]", [newerImage]);
		h.composer.pendingImageLinks = ["local://newer.png"];
		await h.controller.unfocus();

		h.controller.restoreDraft("Worker", "failed [Image #1]", [failedImage], ["local://failed.png"]);
		expect(h.composer.expandedText()).toBe("main draft");
		await h.controller.focusAgent("Worker");
		expect(h.composer.expandedText()).toBe("failed [Image #1]\n\nnewer [Image #2]");
		expect(h.composer.pendingImages).toEqual([failedImage, newerImage]);
		expect(h.composer.pendingImageLinks).toEqual(["local://failed.png", "local://newer.png"]);

		h.composer.setDraft("typed [Image #1]", [newerImage]);
		h.composer.pendingImageLinks = ["local://typed.png"];
		h.controller.restoreDraft("Worker", "retry [Image #1]", [failedImage], ["local://retry.png"]);
		expect(h.composer.expandedText()).toBe("retry [Image #1]\n\ntyped [Image #2]");
		expect(h.composer.pendingImages).toEqual([failedImage, newerImage]);
		expect(h.composer.pendingImageLinks).toEqual(["local://retry.png", "local://typed.png"]);

		h.controller.restoreDraft("Worker", "edited replacement", undefined, undefined, { replace: true });
		expect(h.composer.expandedText()).toBe("edited replacement");
		expect(h.composer.pendingImages).toEqual([]);
		await h.controller.unfocus();
		expect(h.composer.expandedText()).toBe("main draft");
	});
});

describe("pickRecentFocusableAgentId", () => {
	function ref(id: string, overrides: Partial<AgentRef> = {}): AgentRef {
		return {
			id,
			displayName: id,
			kind: "sub",
			status: "running",
			session: null,
			sessionFile: `${id}.jsonl`,
			generation: 0,
			createdAt: 1000,
			lastActivity: 1000,
			...overrides,
		};
	}

	it("orders non-advisor workers by recent activity, including parked and aborted histories", () => {
		const refs = [
			ref("Old", { status: "idle", lastActivity: 1000 }),
			ref("Advisor", { kind: "advisor", lastActivity: 4000 }),
			ref("Parked", { status: "parked", lastActivity: 2000 }),
			ref("Dead", { status: "aborted", lastActivity: 3000 }),
		];
		expect(pickRecentFocusableAgentId(refs)).toBe("Dead");
	});

	it("skips the main session and advisors", () => {
		expect(
			pickRecentFocusableAgentId([
				ref(MAIN_AGENT_ID, { kind: "main", lastActivity: 9000 }),
				ref("Advisor", { kind: "advisor", lastActivity: 8000 }),
				ref("Worker", { status: "idle", lastActivity: 1000 }),
			]),
		).toBe("Worker");
		expect(pickRecentFocusableAgentId([])).toBeUndefined();
		expect(pickRecentFocusableAgentId([ref(MAIN_AGENT_ID, { kind: "main" })])).toBeUndefined();
	});

	it("cycles past advisors to the next worker history, wrapping at the end", () => {
		const refs = [
			ref("Newest", { lastActivity: 3000 }),
			ref("Advisor", { kind: "advisor", lastActivity: 2000 }),
			ref("Parked", { status: "parked", lastActivity: 1000 }),
		];
		expect(pickRecentFocusableAgentId(refs, "Newest")).toBe("Parked");
		expect(pickRecentFocusableAgentId(refs, "Advisor")).toBe("Newest");
		expect(pickRecentFocusableAgentId(refs, "Parked")).toBe("Newest");
		expect(pickRecentFocusableAgentId(refs, "Gone")).toBe("Newest");
	});
});
