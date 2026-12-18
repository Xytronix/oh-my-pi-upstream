/**
 * Focus handoff between the main session and a worker, as the transcript shows it: a view switch
 * replays the destination's history once, a superseded attach never lands over the newer view,
 * and live events delivered across an attach appear exactly once.
 *
 * The reactive shell owns terminal scrollback (it replays history itself), so these cases assert
 * the transcript the presenter mounts rather than raw terminal writes.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { SessionFocusController } from "@oh-my-pi/pi-coding-agent/modes/controllers/session-focus-controller";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession, AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { RequestMonitor } from "@oh-my-pi/pi-coding-agent/session/request-trace";
import type { SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { getAssistantMessageLinkTargets } from "../src/session/transcript/link-targets";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";

function user(text: string, timestamp: number): AgentMessage {
	return { role: "user", content: text, timestamp };
}

function assistant(text: string, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp,
		api: "openai-completions",
		provider: "openai",
		model: "test",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function session(messages: AgentMessage[], sessionId: string) {
	let listener: ((event: AgentSessionEvent) => void | Promise<void>) | undefined;
	let persistence = Promise.resolve();
	const state = { streamMessage: null as AssistantMessage | null, isStreaming: false };
	const stub = {
		messages,
		modelMentions: [],
		get isStreaming() {
			return state.isStreaming;
		},
		set isStreaming(value: boolean) {
			state.isStreaming = value;
		},
		retryAttempt: 0,
		agent: { state, getPendingToolResults: () => [] },
		subscribe(fn: (event: AgentSessionEvent) => void | Promise<void>) {
			listener = fn;
			return () => {
				if (listener === fn) listener = undefined;
			};
		},
		async settleInFlightMessagePersistence() {
			await persistence;
		},
		buildTranscriptSessionContext: () => ({ messages: [...messages] }) as SessionContext,
		activeToolExecutionUpdates: () => [],
		getAsyncJobSnapshot: () => ({ running: [] }),
		getQueuedMessages: () => ({ steering: [], followUp: [] }),
		requests: new RequestMonitor(),
		getToolByName: () => undefined,
		hasBuiltInTool: () => true,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => process.cwd(),
			getEntries: () => messages,
			putBlobSync: () => "unused",
			getConversationTip: () => undefined,
		},
	};
	return {
		session: stub as unknown as AgentSession,
		stub,
		gatePersistence() {
			const gate = Promise.withResolvers<void>();
			persistence = gate.promise;
			return gate.resolve;
		},
		async emit(event: AgentSessionEvent) {
			await listener?.(event);
		},
	};
}

function fixture(mainMessages: AgentMessage[], workerMessages: AgentMessage[]) {
	const main = session(mainMessages, "main-session");
	const worker = session(workerMessages, "worker-session");
	const registry = new AgentRegistry();
	registry.register({
		id: "Worker",
		displayName: "Worker",
		kind: "sub",
		parentId: MAIN_AGENT_ID,
		session: worker.session,
		status: "running",
	});
	const lifecycle = new AgentLifecycleManager(registry);
	const ctx = createInteractiveModeContext({
		session: main.session,
		settings: Settings.isolated({ "display.smoothStreaming": false }),
		initialChatRendered: false,
	});
	ctx.keybindings = KeybindingsManager.inMemory();
	ctx.clearTransientSessionUi = () => {
		ctx.hud.queue.groups.set([]);
		ctx.pendingTools.clear();
		ctx.streaming = undefined;
		ctx.streamingMessage = undefined;
	};
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	ctx.renderSessionContext = helpers.renderSessionContext.bind(helpers);
	ctx.renderSessionContextIncrementally = helpers.renderSessionContextIncrementally.bind(helpers);
	ctx.renderInitialMessages = helpers.renderInitialMessages.bind(helpers);
	const events = new EventController(ctx);
	ctx.eventController = events;
	const focus = new SessionFocusController(ctx, registry, () => lifecycle);
	Object.defineProperties(ctx, {
		session: { configurable: true, value: main.session },
		viewSession: { configurable: true, get: () => focus.target ?? main.session },
		focusedAgentId: { configurable: true, get: () => focus.focusedAgentId },
		focusedWorker: { configurable: true, get: () => focus.worker },
	});
	ctx.unsubscribe = main.session.subscribe(event => events.handleEvent(event));
	return {
		main,
		worker,
		ctx,
		focus,
		helpers,
		/** The mounted transcript as plain rows. */
		transcript: (): string => renderTranscript(ctx, 80).join("\n"),
		stop() {
			focus.dispose();
		},
	};
}

function count(text: string, needle: RegExp): number {
	return text.match(needle)?.length ?? 0;
}

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	initTheme();
});

afterAll(() => {
	resetSettingsForTest();
});

describe("focused view transcript handoff", () => {
	it("restores tall main history after a short worker view without duplicating it", async () => {
		const h = fixture(
			Array.from({ length: 20 }, (_, i) => user(`MAIN-HISTORY-${i}`, i + 1)),
			[user("WORKER-SHORT", 100)],
		);
		try {
			await h.ctx.renderInitialMessages();
			const before = h.transcript();
			expect(count(before, /MAIN-HISTORY-\d+/g)).toBe(20);

			await h.focus.focusAgent("Worker");
			const workerView = h.transcript();
			expect(workerView).toContain("WORKER-SHORT");
			expect(workerView).not.toContain("MAIN-HISTORY-");

			await h.focus.unfocus();
			const after = h.transcript();
			expect(after).not.toContain("WORKER-SHORT");
			for (let i = 0; i < 20; i++) expect(count(after, new RegExp(`MAIN-HISTORY-${i}\\b`, "g"))).toBe(1);
		} finally {
			h.stop();
		}
	});

	it("does not draw destination streaming output over the outgoing transcript during async attach", async () => {
		const h = fixture([user("MAIN-ONLY", 1)], [user("WORKER-ONLY", 2)]);
		try {
			await h.ctx.renderInitialMessages();
			await h.focus.focusAgent("Worker");
			const release = h.main.gatePersistence();
			const returning = h.focus.unfocus();
			const live = assistant("MAIN-LIVE", 3);
			h.main.stub.isStreaming = true;
			h.main.stub.agent.state.streamMessage = live;
			// The attachment holds live events behind its rebuild, which waits on the gated persistence.
			const delivered = Promise.all([
				h.main.emit({ type: "message_start", message: live }),
				h.main.emit({
					type: "message_update",
					message: live,
					assistantMessageEvent: { type: "start", partial: live },
				} as AgentSessionEvent),
			]);
			await Promise.resolve();
			expect(h.transcript()).not.toContain("MAIN-LIVE");
			expect(h.transcript()).toContain("WORKER-ONLY");
			release();
			await returning;
			await delivered;
			const after = h.transcript();
			expect(after).not.toContain("WORKER-ONLY");
			expect(count(after, /MAIN-LIVE/g)).toBe(1);
		} finally {
			h.stop();
		}
	});

	it("shows main results that landed while a tall worker was focused, and the worker again on return", async () => {
		const h = fixture(
			[user("MAIN-SHORT", 1)],
			Array.from({ length: 16 }, (_, i) => user(`WORKER-HISTORY-${i}`, i + 100)),
		);
		try {
			await h.ctx.renderInitialMessages();
			await h.focus.focusAgent("Worker");
			expect(count(h.transcript(), /WORKER-HISTORY-\d+/g)).toBe(16);

			h.main.stub.messages.push(user("MAIN-BACKGROUND-RESULT", 30));
			await h.focus.unfocus();
			const main = h.transcript();
			expect(main).not.toContain("WORKER-HISTORY-");
			expect(count(main, /MAIN-BACKGROUND-RESULT/g)).toBe(1);

			await h.focus.focusAgent("Worker");
			const worker = h.transcript();
			expect(worker).toContain("WORKER-HISTORY-15");
			for (let i = 0; i < 16; i++) expect(count(worker, new RegExp(`WORKER-HISTORY-${i}\\b`, "g"))).toBe(1);
		} finally {
			h.stop();
		}
	});

	it("cannot land an older replay after returning to main while link resolution is pending", async () => {
		const h = fixture([user("MAIN-CURRENT", 1)], [assistant("OLD-WORKER [file](./worker.ts)", 2)]);
		const started = Promise.withResolvers<void>();
		const links = Promise.withResolvers<ReadonlyMap<string, string>>();
		h.ctx.resolveAssistantMessageLinkHrefs = async () => {
			started.resolve();
			return links.promise;
		};
		try {
			await h.ctx.renderInitialMessages();
			const oldFocus = h.focus.focusAgent("Worker");
			await started.promise;
			await h.focus.unfocus();
			await oldFocus;
			expect(h.focus.focusedAgentId).toBeUndefined();
			expect(h.ctx.viewSession).toBe(h.main.session);
			expect(h.transcript()).toContain("MAIN-CURRENT");
			expect(h.transcript()).not.toContain("OLD-WORKER");

			links.resolve(new Map([["./worker.ts", "/tmp/worker.ts"]]));
			await Promise.resolve();
			await Promise.resolve();
			expect(h.transcript()).toContain("MAIN-CURRENT");
			expect(h.transcript()).not.toContain("OLD-WORKER");
			expect(h.focus.focusedAgentId).toBeUndefined();
			// The superseded replay published its resolution nowhere.
			expect(getAssistantMessageLinkTargets(h.ctx).has("./worker.ts")).toBe(false);
			expect(getAssistantMessageLinkTargets({ viewSession: h.worker.session }).has("./worker.ts")).toBe(false);

			await h.focus.focusAgent("Worker");
			expect(h.transcript()).toContain("OLD-WORKER");
			expect(getAssistantMessageLinkTargets(h.ctx).get("./worker.ts")).toBe("/tmp/worker.ts");
		} finally {
			links.resolve(new Map());
			h.stop();
		}
	});

	it("cancels an incremental worker replay without replacing the newer main transcript", async () => {
		const h = fixture(
			[user("MAIN-AFTER-CANCEL", 1)],
			Array.from({ length: 80 }, (_, i) => user(`WORKER-CHUNK-${i}`, i + 100)),
		);
		let returning: Promise<void> | undefined;
		const addMessage = h.helpers.addMessageToChat.bind(h.helpers);
		h.helpers.addMessageToChat = (message, ...rest) => {
			const result = addMessage(message, ...rest);
			if (returning === undefined && message.role === "user" && message.content === "WORKER-CHUNK-31") {
				queueMicrotask(() => {
					returning = h.focus.unfocus();
				});
			}
			return result;
		};
		try {
			await h.ctx.renderInitialMessages();
			await h.focus.focusAgent("Worker");
			expect(returning).toBeDefined();
			await returning;
			const text = h.transcript();
			expect(text).not.toContain("WORKER-CHUNK-");
			expect(count(text, /MAIN-AFTER-CANCEL/g)).toBe(1);
		} finally {
			h.stop();
		}
	});

	it("delivers live deltas that arrive during a gated attach exactly once", async () => {
		const h = fixture([user("MAIN-RESIZE", 1)], [user("WORKER-BEFORE-RESIZE", 2)]);
		try {
			await h.ctx.renderInitialMessages();
			await h.focus.focusAgent("Worker");
			const release = h.main.gatePersistence();
			const returning = h.focus.unfocus();
			const live = assistant("MAIN-RESIZED-LIVE", 3);
			h.main.stub.isStreaming = true;
			h.main.stub.agent.state.streamMessage = live;
			// Delivered once the rebuild that the gated persistence holds has finished.
			const started = h.main.emit({ type: "message_start", message: live });
			release();
			await returning;
			await started;
			live.content = [{ type: "text", text: "MAIN-RESIZED-LIVE-AFTER" }];
			await h.main.emit({
				type: "message_update",
				message: live,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "-AFTER", partial: live },
			} as AgentSessionEvent);
			h.main.stub.messages.push(live);
			h.main.stub.agent.state.streamMessage = null;
			h.main.stub.isStreaming = false;
			await h.main.emit({ type: "message_end", message: live });
			const text = h.transcript();
			expect(text).not.toContain("WORKER-BEFORE-RESIZE");
			expect(count(text, /MAIN-RESIZED-LIVE-AFTER/g)).toBe(1);
		} finally {
			h.stop();
		}
	});

	it("keeps completed assistant history and catches up the hidden main stream on return", async () => {
		const h = fixture([user("MAIN-STREAM-PROMPT", 1)], [user("WORKER-STREAM-PAUSE", 2)]);
		try {
			// Persisted assistant messages replay as finalized transcript blocks; the separate live
			// message below must not be used to manufacture history.
			const head = assistant(Array.from({ length: 12 }, (_, i) => `STREAM-PARAGRAPH-${i}`).join("\n\n"), 2);
			h.main.stub.messages.push(head);
			await h.ctx.renderInitialMessages();
			const tail = { type: "text" as const, text: "STREAM-LIVE-TAIL" };
			const live = assistant(tail.text, 3);
			live.content = [tail];
			h.main.stub.isStreaming = true;
			h.main.stub.agent.state.streamMessage = live;
			await h.main.emit({ type: "message_start", message: live });
			await h.main.emit({
				type: "message_update",
				message: live,
				assistantMessageEvent: { type: "start", partial: live },
			} as AgentSessionEvent);
			const before = h.transcript();
			expect(before).toContain("STREAM-LIVE-TAIL");
			expect(count(before, /STREAM-PARAGRAPH-\d+/g)).toBe(12);

			await h.focus.focusAgent("Worker");
			// The main stream grows while its view is detached.
			tail.text += "\n\nSTREAM-AWAY-TAIL";
			await h.main.emit({
				type: "message_update",
				message: live,
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "\n\nSTREAM-AWAY-TAIL",
					partial: live,
				},
			} as AgentSessionEvent);
			expect(h.transcript()).not.toContain("STREAM-AWAY-TAIL");

			await h.focus.unfocus();
			const after = h.transcript();
			for (let i = 0; i < 12; i++) expect(count(after, new RegExp(`STREAM-PARAGRAPH-${i}\\b`, "g"))).toBe(1);
			expect(count(after, /STREAM-AWAY-TAIL/g)).toBe(1);
			expect(after).not.toContain("WORKER-STREAM-PAUSE");
		} finally {
			h.stop();
		}
	});
});
