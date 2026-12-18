import { afterEach, describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { LiveCaptureFactory, LiveSessionCallbacks } from "@oh-my-pi/pi-coding-agent/live/controller";
import { LiveSessionController } from "@oh-my-pi/pi-coding-agent/live/controller";
import { buildRealtimeSocketUrl } from "@oh-my-pi/pi-coding-agent/live/create-backend";
import { parseLiveModel } from "@oh-my-pi/pi-coding-agent/live/models";
import {
	buildRealtimeSessionUpdate,
	LIVE_DELEGATE_TOOL_NAME,
	parseDelegateArguments,
	REALTIME_SAMPLE_RATE,
} from "@oh-my-pi/pi-coding-agent/live/realtime-ws";
import { resolveLiveTarget } from "@oh-my-pi/pi-coding-agent/live/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";

type Json = Record<string, any>;

/** Scripted OpenAI-Realtime-style server: records client events and lets tests push server events. */
function mockRealtimeServer(onClientEvent?: (event: Json, send: (event: Json) => void) => void) {
	const received: Json[] = [];
	const waiters: Array<{ match: (event: Json) => boolean; resolve: (event: Json) => void }> = [];
	let socket: Bun.ServerWebSocket<unknown> | undefined;
	let upgrade: { url: string; authorization: string | null; extra: string | null } | undefined;
	const send = (event: Json) => socket?.send(JSON.stringify(event));
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			upgrade = {
				url: request.url,
				authorization: request.headers.get("authorization"),
				extra: request.headers.get("x-extra"),
			};
			return srv.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 });
		},
		websocket: {
			open(ws) {
				socket = ws;
				send({ type: "session.created", session: { id: "sess_1" } });
			},
			message(_ws, raw) {
				const event = JSON.parse(String(raw)) as Json;
				received.push(event);
				for (let index = waiters.length - 1; index >= 0; index -= 1) {
					if (waiters[index]!.match(event)) waiters.splice(index, 1)[0]!.resolve(event);
				}
				if (onClientEvent) onClientEvent(event, send);
				else if (event.type === "session.update") send({ type: "session.updated", session: { id: "sess_1" } });
			},
		},
	});
	return {
		server,
		received,
		send,
		get upgrade() {
			return upgrade;
		},
		close: (code: number, reason: string) => socket?.close(code, reason),
		next(match: (event: Json) => boolean): Promise<Json> {
			const found = received.find(match);
			if (found) return Promise.resolve(found);
			const { promise, resolve } = Promise.withResolvers<Json>();
			waiters.push({ match, resolve });
			return promise;
		},
	};
}

/** Loopback socket delivery has no client-side completion signal, so poll briefly for the effect. */
async function until(check: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 400 && !check(); attempt += 1) await Bun.sleep(5);
	expect(check()).toBe(true);
}

function pcm16Base64(value: number, samples: number): string {
	const pcm = new Int16Array(samples).fill(Math.round(value * 0x7fff));
	return Buffer.from(pcm.buffer).toString("base64");
}

function assistant(text: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return { role: "assistant", content: [{ type: "text", text }], stopReason } as AssistantMessage;
}

function harness(
	baseUrl: string,
	model = "gateway/xai/grok-voice-latest",
	overrides: { baseUrl?: string | undefined; voice?: string } = {},
) {
	const providerBaseUrl = "baseUrl" in overrides ? overrides.baseUrl : baseUrl;
	const listeners: Array<(event: AgentSessionEvent) => void> = [];
	const handoffs: Array<{ content: unknown; triggerTurn: unknown }> = [];
	const phases: string[] = [];
	const outputLevels: number[] = [];
	const writes: Float32Array[] = [];
	let playbackStops = 0;
	let micSampleRate = 0;
	let mic: ((error: Error | null, samples: Float32Array) => void) | undefined;
	const terminal = Promise.withResolvers<Error | undefined>();
	const session = {
		sessionId: "session-1",
		settings: Settings.isolated({}),
		messages: [],
		sessionManager: { appendCustomEntry: () => "" },
		modelRegistry: {
			authStorage: {},
			getProviderBaseUrl: () => providerBaseUrl,
			getApiKeyForProvider: async () => "test-key",
			getProviderHeaders: async () => ({ "x-extra": "1" }),
		},
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.push(listener);
			return () => {};
		},
		async sendCustomMessage(message: { content: unknown }, options: { triggerTurn?: boolean }) {
			handoffs.push({ content: message.content, triggerTurn: options.triggerTurn });
		},
	} as unknown as AgentSession;
	const capture: LiveCaptureFactory = (sampleRate, onAudio) => {
		micSampleRate = sampleRate;
		mic = onAudio;
		return { stop() {} };
	};
	const callbacks: LiveSessionCallbacks = {
		onPhase: phase => phases.push(phase),
		onLevels: (_input, output) => outputLevels.push(output),
		onTranscript: () => {},
		onTerminal: error => terminal.resolve(error),
	};
	const controller = new LiveSessionController({
		session,
		callbacks,
		model,
		voice: overrides.voice ?? "eve",
		extractAssistantText: message => message.content.map(part => (part.type === "text" ? part.text : "")).join(""),
		audio: {
			capture,
			playback: () => ({
				write: samples => writes.push(samples),
				stop: () => {
					playbackStops += 1;
				},
			}),
		},
	});
	return {
		controller,
		handoffs,
		phases,
		outputLevels,
		writes,
		terminal: terminal.promise,
		get playbackStops() {
			return playbackStops;
		},
		get micSampleRate() {
			return micSampleRate;
		},
		mic: (samples: Float32Array) => mic?.(null, samples),
		emit: (event: AgentSessionEvent) => {
			for (const listener of listeners) listener(event);
		},
	};
}

let cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const step of cleanup.reverse()) await step();
	cleanup = [];
});

describe("live model selection", () => {
	test("routes Codex, xAI, OpenAI and gateway selectors to their backend and dialect", () => {
		expect(parseLiveModel("openai-codex/live")).toEqual({ kind: "codex", id: "openai-codex/live" });
		expect(parseLiveModel("xai-grok-build/grok-voice-latest")).toMatchObject({
			kind: "realtime",
			provider: "xai-grok-build",
			model: "grok-voice-latest",
			dialect: "xai",
		});
		expect(parseLiveModel("bifrost/xai/grok-voice-latest")).toMatchObject({
			provider: "bifrost",
			model: "xai/grok-voice-latest",
			dialect: "xai",
		});
		expect(parseLiveModel("bifrost/openai/gpt-realtime")).toMatchObject({
			dialect: "openai",
			opera: false,
		});
		expect(parseLiveModel("opera-neon/opera-live")).toMatchObject({
			kind: "realtime",
			provider: "opera-neon",
			model: "opera-live",
			dialect: "openai",
			opera: true,
		});
		expect(parseLiveModel("bifrost/Opera/opera-live")).toMatchObject({ provider: "bifrost", opera: true });
		expect(() => parseLiveModel("grok-voice-latest")).toThrow("expected <provider>/<model>");
	});

	test("detects the xAI dialect through nested gateway paths", () => {
		const nested = parseLiveModel("bifrost/team-gateway/xai-grok-build/grok-voice-latest");
		expect(nested).toMatchObject({ provider: "bifrost", dialect: "xai", opera: false });
		expect(parseLiveModel("bifrost/team-gateway/openai/gpt-realtime")).toMatchObject({ dialect: "openai" });
		const voice = resolveLiveTarget(
			Settings.isolated({ modelRoles: { live: "bifrost/team-gateway/xai-grok-build/grok-voice-latest" } }),
		);
		expect(voice).toEqual({ model: "bifrost/team-gateway/xai-grok-build/grok-voice-latest", voice: "eve" });
	});

	test("validates the voice against the selected backend", () => {
		// Codex speaks in the account's voice unless one is chosen; the account's list validates it at start.
		expect(resolveLiveTarget(Settings.isolated({}))).toEqual({ model: "openai-codex/live", voice: undefined });
		expect(resolveLiveTarget(Settings.isolated({}), "sol").voice).toBe("sol");
		const xai = Settings.isolated({ "live.model": "xai-grok-build/grok-voice-latest" });
		expect(resolveLiveTarget(xai)).toEqual({ model: "xai-grok-build/grok-voice-latest", voice: "eve" });
		expect(resolveLiveTarget(xai, "rex").voice).toBe("rex");
		expect(() => resolveLiveTarget(xai, "sol")).toThrow('Voice "sol" is not available');
		const openai = Settings.isolated({ "live.model": "openai/gpt-realtime", "live.openaiVoice": "cedar" });
		expect(resolveLiveTarget(openai).voice).toBe("cedar");
		const opera = Settings.isolated({ "live.model": "opera-neon/opera-live", "live.openaiVoice": "cedar" });
		expect(resolveLiveTarget(opera)).toEqual({ model: "opera-neon/opera-live", voice: "auto" });
		expect(() => resolveLiveTarget(opera, "cedar")).toThrow('Voice "cedar" is not available');
	});

	test("the live role takes precedence over live.model", () => {
		const both = Settings.isolated({
			modelRoles: { live: "xai-grok-build/grok-voice-latest" },
			"live.model": "openai/gpt-realtime",
		});
		expect(resolveLiveTarget(both)).toEqual({ model: "xai-grok-build/grok-voice-latest", voice: "eve" });
		const withEffort = Settings.isolated({ modelRoles: { live: "openai/gpt-realtime-2.1:high" } });
		expect(resolveLiveTarget(withEffort).model).toBe("openai/gpt-realtime-2.1");
		const settingOnly = Settings.isolated({ "live.model": "openai/gpt-realtime" });
		expect(resolveLiveTarget(settingOnly).model).toBe("openai/gpt-realtime");
		expect(() => resolveLiveTarget(Settings.isolated({ modelRoles: { live: "grok-voice-latest" } }))).toThrow(
			'Invalid live role "grok-voice-latest"',
		);
	});

	test("builds the realtime socket URL under the provider base URL", () => {
		expect(buildRealtimeSocketUrl("https://gateway.example/v1/", "xai/grok-voice-latest")).toBe(
			"wss://gateway.example/v1/realtime?model=xai%2Fgrok-voice-latest",
		);
		expect(buildRealtimeSocketUrl("http://127.0.0.1:9/v1", "gpt-realtime")).toBe(
			"ws://127.0.0.1:9/v1/realtime?model=gpt-realtime",
		);
	});
});

describe("realtime session.update", () => {
	test("xAI dialect keeps voice and VAD at the session top level", () => {
		const update = buildRealtimeSessionUpdate("xai", "be brief", "eve") as Json;
		expect(update.session).toMatchObject({
			instructions: "be brief",
			voice: "eve",
			turn_detection: { type: "server_vad" },
			audio: { input: { format: { type: "audio/pcm", rate: 24_000 } } },
		});
		expect(update.session.tools[0]).toMatchObject({ type: "function", name: LIVE_DELEGATE_TOOL_NAME });
	});

	test("OpenAI GA dialect nests voice, VAD and transcription under audio", () => {
		const update = buildRealtimeSessionUpdate("openai", "be brief", "marin") as Json;
		expect(update.session).toMatchObject({
			type: "realtime",
			output_modalities: ["audio"],
			audio: {
				input: { turn_detection: { type: "server_vad" }, transcription: { model: "gpt-4o-mini-transcribe" } },
				output: { voice: "marin", format: { type: "audio/pcm", rate: 24_000 } },
			},
			tool_choice: "auto",
		});
	});

	test("delegate arguments carry request and context", () => {
		expect(parseDelegateArguments('{"request":"list files","context":"in the repo"}')).toBe(
			"list files\n\nConversation context: in the repo",
		);
		expect(parseDelegateArguments('{"request":"list files"}')).toBe("list files");
		expect(parseDelegateArguments("not json")).toBe("not json");
	});
});

describe("RealtimeWsBackend through LiveSessionController", () => {
	test("configures the session, streams audio, delegates, and returns the result as the call output", async () => {
		const mock = mockRealtimeServer();
		cleanup.push(() => mock.server.stop(true));
		const h = harness(`http://127.0.0.1:${mock.server.port}/v1`);
		cleanup.push(() => h.controller.stop());

		await h.controller.start();
		expect(mock.upgrade).toMatchObject({ authorization: "Bearer test-key", extra: "1" });
		expect(new URL(mock.upgrade!.url).searchParams.get("model")).toBe("xai/grok-voice-latest");
		const update = mock.received.find(event => event.type === "session.update")!;
		expect(update.session).toMatchObject({ voice: "eve", tools: [{ name: "delegate" }] });
		expect(update.session.instructions).toContain("`delegate`");
		expect(h.micSampleRate).toBe(REALTIME_SAMPLE_RATE);

		// Microphone PCM goes out as PCM16 appends of ~50 ms.
		h.mic(new Float32Array(REALTIME_SAMPLE_RATE / 10).fill(0.5));
		const append = await mock.next(event => event.type === "input_audio_buffer.append");
		const bytes = Buffer.from(append.audio, "base64");
		const appended = new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length));
		expect(appended.length).toBe(REALTIME_SAMPLE_RATE / 20);
		expect(appended[0]).toBe(Math.trunc(0.5 * 0x7fff));

		// Assistant audio reaches the speaker and drives output levels on the playback clock.
		mock.send({ type: "response.output_audio.delta", delta: pcm16Base64(0.25, 2_400) });
		await until(() => h.writes.length === 1 && h.outputLevels.some(level => level > 0.2));
		expect(h.writes[0]![0]).toBeCloseTo(0.25, 3);

		// Barge-in drops queued speaker audio.
		mock.send({ type: "input_audio_buffer.speech_started" });
		await until(() => h.playbackStops === 1);

		// A delegate call is handed to the AgentSession as a triggered turn.
		mock.send({ type: "response.created", response: { id: "resp_1" } });
		mock.send({
			type: "response.function_call_arguments.done",
			call_id: "call_1",
			name: "delegate",
			arguments: JSON.stringify({ request: "List the files", context: "User is in the repo root" }),
		});
		await until(() => h.handoffs.length === 1);
		expect(h.handoffs).toEqual([
			{ content: "List the files\n\nConversation context: User is in the repo root", triggerTurn: true },
		]);
		expect(h.controller.phase).toBe("working");

		// Progress is silent context; the final answer is the call's output plus a response.create
		// held until the in-flight response is done.
		h.emit({ type: "message_start", message: assistant("", "toolUse") } as AgentSessionEvent);
		h.emit({ type: "message_end", message: assistant("Listing the directory", "toolUse") } as AgentSessionEvent);
		const progress = await mock.next(
			event => event.type === "conversation.item.create" && event.item.type === "message",
		);
		expect(progress.item.role).toBe("system");
		expect(progress.item.content[0].text).toContain("Listing the directory");

		h.emit({
			type: "agent_end",
			messages: [assistant("There are three files: a, b and c.", "stop")],
		} as unknown as AgentSessionEvent);
		const output = await mock.next(
			event => event.type === "conversation.item.create" && event.item.type === "function_call_output",
		);
		expect(output.item).toEqual({
			type: "function_call_output",
			call_id: "call_1",
			output: "There are three files: a, b and c.",
		});
		// Barrier: a mute sends input_audio_buffer.clear; an undeferred response.create would precede it.
		h.controller.toggleMute();
		await mock.next(event => event.type === "input_audio_buffer.clear");
		expect(mock.received.some(event => event.type === "response.create")).toBe(false);
		h.controller.toggleMute();
		mock.send({ type: "response.done", response: { id: "resp_1" } });
		await mock.next(event => event.type === "response.create");
		expect(h.controller.phase).not.toBe("working");

		// Per-event errors leave the session open; a close ends it with the cause.
		mock.send({ type: "error", error: { type: "invalid_request_error", message: "bad event" } });
		h.controller.toggleMute();
		await until(() => mock.received.filter(event => event.type === "input_audio_buffer.clear").length === 2);
		expect(h.controller.phase).toBe("muted");
		mock.close(1011, "upstream gone");
		const error = await h.terminal;
		expect(error?.message).toContain("closed (1011): upstream gone");
	});

	test("a newer delegate call supersedes the pending one", async () => {
		const mock = mockRealtimeServer();
		cleanup.push(() => mock.server.stop(true));
		const h = harness(`http://127.0.0.1:${mock.server.port}/v1`);
		cleanup.push(() => h.controller.stop());
		await h.controller.start();
		for (const id of ["call_a", "call_b"]) {
			mock.send({
				type: "response.function_call_arguments.done",
				call_id: id,
				name: "delegate",
				arguments: `{"request":"task ${id}"}`,
			});
		}
		const superseded = await mock.next(event => event.item?.call_id === "call_a");
		expect(superseded.item.output).toContain("Superseded");
		await until(() => h.handoffs.length === 2);
		expect(h.handoffs.map(handoff => handoff.content)).toEqual(["task call_a", "task call_b"]);
	});

	test("a delegation whose run ends without an answer still closes its delegate call", async () => {
		const mock = mockRealtimeServer();
		cleanup.push(() => mock.server.stop(true));
		const h = harness(`http://127.0.0.1:${mock.server.port}/v1`);
		cleanup.push(() => h.controller.stop());
		await h.controller.start();
		mock.send({
			type: "response.function_call_arguments.done",
			call_id: "call_quiet",
			name: "delegate",
			arguments: `{"request":"run the build"}`,
		});
		await until(() => h.handoffs.length === 1);
		// The run was interrupted before the agent said anything.
		h.emit({ type: "agent_end", messages: [] } as unknown as AgentSessionEvent);
		const output = await mock.next(event => event.item?.call_id === "call_quiet");
		expect(output.item).toEqual({
			type: "function_call_output",
			call_id: "call_quiet",
			output: "The work finished without a final answer.",
		});
		expect(h.controller.phase).not.toBe("working");
	});

	test("a session.update rejection fails the start", async () => {
		const mock = mockRealtimeServer((event, send) => {
			if (event.type === "session.update") {
				send({ type: "error", error: { type: "invalid_request_error", message: "voice not found" } });
			}
		});
		cleanup.push(() => mock.server.stop(true));
		const h = harness(`http://127.0.0.1:${mock.server.port}/v1`);
		await expect(h.controller.start()).rejects.toThrow("rejected the session: voice not found");
		expect((await h.terminal)?.message).toContain("voice not found");
	});

	test("caller-owned WebRTC audio is refused outside Codex", async () => {
		const session = {
			sessionId: "session-1",
			settings: Settings.isolated({}),
			messages: [],
			sessionManager: { appendCustomEntry: () => "" },
			modelRegistry: { authStorage: {} },
			subscribe: () => () => {},
		} as unknown as AgentSession;
		const controller = new LiveSessionController({
			session,
			callbacks: { onPhase() {}, onLevels() {}, onTranscript() {}, onTerminal() {} },
			model: "xai-grok-build/grok-voice-latest",
			sdpOffer: "v=0",
			extractAssistantText: () => "",
		});
		await expect(controller.start()).rejects.toThrow("needs live.model openai-codex/live");
	});

	test("Opera opens on the opera-shim with the delegate tool and the tool prompt", async () => {
		const mock = mockRealtimeServer();
		cleanup.push(() => mock.server.stop(true));
		const previous = Bun.env.OPERA_NEON_BASE_URL;
		Bun.env.OPERA_NEON_BASE_URL = `http://127.0.0.1:${mock.server.port}/v1`;
		cleanup.push(() => {
			if (previous === undefined) delete Bun.env.OPERA_NEON_BASE_URL;
			else Bun.env.OPERA_NEON_BASE_URL = previous;
		});
		// No provider base URL: opera-neon is an API-key login, not a model provider.
		const h = harness("", "opera-neon/opera-live", { baseUrl: undefined, voice: "auto" });
		cleanup.push(() => h.controller.stop());

		await h.controller.start();
		expect(mock.upgrade?.authorization).toBe("Bearer test-key");
		expect(new URL(mock.upgrade!.url).pathname).toBe("/v1/realtime");
		expect(new URL(mock.upgrade!.url).searchParams.get("model")).toBe("opera-live");
		const update = mock.received.find(event => event.type === "session.update")!;
		expect(update.session).toMatchObject({
			tools: [{ name: "delegate" }],
			tool_choice: "auto",
			audio: { output: { voice: "auto" } },
		});
		expect(update.session.instructions).toContain("`delegate`");

		// Opera's tool call comes back as a normal function call and reaches the session.
		mock.send({ type: "response.created", response: { id: "resp_1" } });
		mock.send({ type: "response.output_audio.delta", delta: pcm16Base64(0.25, 2_400) });
		await until(() => h.writes.length === 1);
		mock.send({
			type: "response.function_call_arguments.done",
			call_id: "call_1",
			name: "delegate",
			arguments: JSON.stringify({ request: "List the files" }),
		});
		await until(() => h.handoffs.length === 1);
		expect(h.handoffs).toEqual([{ content: "List the files", triggerTurn: true }]);
	});
});
