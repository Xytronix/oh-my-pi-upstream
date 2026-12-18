import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { LiveBackend, LiveBackendCallbacks, LivePlayback, LivePlaybackFactory } from "./backend";
import type { LiveRealtimeDialect } from "./models";
import type { LiveServerEvent } from "./protocol";

/** PCM16 rate used for both directions: OpenAI GA only accepts 24 kHz, and it is xAI's default. */
export const REALTIME_SAMPLE_RATE = 24_000;

/** Name of the function tool the realtime model calls to hand work to the AgentSession. */
export const LIVE_DELEGATE_TOOL_NAME = "delegate";

const CONNECT_TIMEOUT_MS = 15_000;
/** Microphone audio is sent in ~50 ms appends instead of one event per capture callback. */
const INPUT_FLUSH_SAMPLES = REALTIME_SAMPLE_RATE / 20;
/** Output level window (~50 ms), matching the native WebRTC peer's level cadence. */
const OUTPUT_LEVEL_WINDOW = REALTIME_SAMPLE_RATE / 20;
const OUTPUT_LEVEL_TICK_MS = 50;
const OPENAI_INPUT_TRANSCRIPTION_MODEL = "gpt-4o-mini-transcribe";

/** Function tool declared in `session.update`; flat (OpenAI GA) shape, which xAI also accepts. */
export const LIVE_DELEGATE_TOOL = {
	type: "function",
	name: LIVE_DELEGATE_TOOL_NAME,
	description:
		"Hand repository work, coding, investigation, commands, tool use or verification to your own execution backend. " +
		"The call returns once that work has finished, with its final answer; call it again for a new or changed request.",
	parameters: {
		type: "object",
		properties: {
			request: {
				type: "string",
				description: "Complete plain-language request, as you would state it to yourself.",
			},
			context: {
				type: "string",
				description: "Relevant conversational context the request depends on (preferences, earlier answers).",
			},
		},
		required: ["request"],
	},
} as const;

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";
type UnknownRecord = Record<string, unknown>;

/** Configuration for one OpenAI-Realtime-compatible WebSocket session. */
export interface RealtimeWsBackendOptions {
	/** `ws(s)://…/realtime?model=…` endpoint. */
	url: string;
	dialect: LiveRealtimeDialect;
	/** Upgrade headers, including authorization. */
	headers: Record<string, string>;
	/** HTTP proxy for the upgrade, if any. */
	proxy?: string;
	instructions: string;
	/** Output voice; unset leaves the provider's default. */
	voice?: string;
	callbacks: LiveBackendCallbacks;
	/** Speaker sink for assistant PCM. */
	createPlayback: LivePlaybackFactory;
	/** Human-readable backend name used in errors, e.g. `xAI realtime`. */
	label: string;
	connectTimeoutMs?: number;
}

/**
 * Builds the `session.update` that configures audio, server VAD, voice, instructions and the
 * delegate tool.
 */
export function buildRealtimeSessionUpdate(
	dialect: LiveRealtimeDialect,
	instructions: string,
	voice: string | undefined,
): UnknownRecord {
	const format = { type: "audio/pcm", rate: REALTIME_SAMPLE_RATE };
	const tools = [LIVE_DELEGATE_TOOL];
	if (dialect === "xai") {
		return {
			type: "session.update",
			session: {
				instructions,
				...(voice ? { voice } : {}),
				turn_detection: { type: "server_vad" },
				audio: { input: { format }, output: { format } },
				tools,
			},
		};
	}
	return {
		type: "session.update",
		session: {
			type: "realtime",
			instructions,
			output_modalities: ["audio"],
			audio: {
				input: {
					format,
					transcription: { model: OPENAI_INPUT_TRANSCRIPTION_MODEL },
					turn_detection: { type: "server_vad" },
				},
				output: { format, ...(voice ? { voice } : {}) },
			},
			tools,
			tool_choice: "auto",
		},
	};
}

/** Extracts the delegated request text from `delegate` call arguments. */
export function parseDelegateArguments(raw: string): string {
	let request = raw.trim();
	let context = "";
	try {
		const parsed: unknown = JSON.parse(raw);
		if (isRecord(parsed)) {
			request = typeof parsed.request === "string" ? parsed.request.trim() : "";
			context = typeof parsed.context === "string" ? parsed.context.trim() : "";
		}
	} catch {
		// Not JSON: the raw argument string is the request.
	}
	if (!context) return request;
	if (!request) return context;
	return `${request}\n\nConversation context: ${context}`;
}

function errorMessage(payload: UnknownRecord): string {
	const error = payload.error;
	if (isRecord(error) && typeof error.message === "string") return error.message;
	if (typeof payload.message === "string") return payload.message;
	return JSON.stringify(error ?? payload);
}

function pcm16ToFloat32(base64: string): Float32Array {
	const bytes = Buffer.from(base64, "base64");
	const count = bytes.length >> 1;
	const samples = new Float32Array(count);
	for (let index = 0; index < count; index += 1) samples[index] = bytes.readInt16LE(index * 2) / 0x8000;
	return samples;
}

/**
 * Live backend over an OpenAI-Realtime-compatible WebSocket (xAI Grok Voice, OpenAI `gpt-realtime`,
 * or a gateway relaying either). Delegation is the `delegate` function tool: a call becomes a
 * `delegation.created` event, progress goes in as silent system messages, and the final answer is the
 * call's `function_call_output` followed by `response.create`, so the model speaks it as its own.
 */
export class RealtimeWsBackend implements LiveBackend {
	readonly inputSampleRate = REALTIME_SAMPLE_RATE;
	readonly sdpAnswer = undefined;
	/** These providers report no per-call usage on the socket. */
	readonly usage = undefined;
	readonly #options: RealtimeWsBackendOptions;
	#socket: WebSocket | undefined;
	#state: Lifecycle = "idle";
	#connectPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#failureReported = false;
	#lastError: string | undefined;
	#muted = false;
	readonly #input = new Int16Array(INPUT_FLUSH_SAMPLES);
	#inputLength = 0;
	/** Delegate calls awaiting their `function_call_output`. */
	readonly #pendingCalls = new Set<string>();
	#responseActive = false;
	#responseQueued = false;
	#playback: LivePlayback | undefined;
	/** Scheduled output levels: `[performance.now() ms, level]` pairs in playback order. */
	#levels: Array<[number, number]> = [];
	#levelHead = 0;
	#playbackEnd = 0;
	#levelTimer: NodeJS.Timeout | undefined;

	constructor(options: RealtimeWsBackendOptions) {
		this.#options = options;
	}

	get voice(): string | undefined {
		return this.#options.voice;
	}

	connect(): Promise<void> {
		if (this.#state === "connected") return Promise.resolve();
		if (this.#connectPromise) return this.#connectPromise;
		if (this.#state !== "idle") return Promise.reject(new Error(`${this.#options.label} session is closed`));
		this.#state = "connecting";
		this.#connectPromise = this.#connect().catch(async error => {
			await this.close();
			throw error;
		});
		return this.#connectPromise;
	}

	async #connect(): Promise<void> {
		const { label, url, headers, proxy } = this.#options;
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const socket: WebSocket = Reflect.construct(WebSocket, [url, { headers, proxy } satisfies Bun.WebSocketOptions]);
		this.#socket = socket;
		let settled = false;
		const settle = (error?: Error): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			if (error) reject(error);
			else resolve();
		};
		const timeout = setTimeout(
			() => settle(new Error(`${label} did not configure the session in time`)),
			this.#options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
		);
		socket.onopen = () => {
			socket.send(
				JSON.stringify(
					buildRealtimeSessionUpdate(this.#options.dialect, this.#options.instructions, this.#options.voice),
				),
			);
		};
		socket.onmessage = event => {
			if (typeof event.data !== "string") return;
			let payload: unknown;
			try {
				payload = JSON.parse(event.data);
			} catch {
				return;
			}
			if (!isRecord(payload) || typeof payload.type !== "string") return;
			if (!settled) {
				if (payload.type === "error") {
					settle(new Error(`${label} rejected the session: ${errorMessage(payload)}`));
					return;
				}
				if (payload.type === "session.updated") {
					if (this.#state !== "connecting") {
						settle(new Error(`${label} session closed while connecting`));
						return;
					}
					this.#state = "connected";
					settle();
				}
			}
			this.#handleEvent(payload);
		};
		socket.onerror = event => {
			const detail = event instanceof ErrorEvent && event.message ? `: ${event.message}` : "";
			if (!settled) {
				settle(new Error(`${label} connection failed${detail}`));
				return;
			}
			this.#reportFailure(`${label} connection failed${detail}`);
		};
		socket.onclose = event => {
			const reason = event.reason || this.#lastError;
			const detail = `${label} closed (${event.code})${reason ? `: ${reason}` : ""}`;
			if (!settled) {
				settle(new Error(detail));
				return;
			}
			if (this.#socket !== socket) return;
			this.#socket = undefined;
			this.#reportFailure(detail);
		};
		await promise;
	}

	#handleEvent(payload: UnknownRecord): void {
		if (this.#state !== "connected") return;
		switch (payload.type) {
			case "session.created":
				this.#emit({ type: "session.started", session: { id: this.#sessionId(payload) } });
				break;
			case "session.updated":
				this.#emit({ type: "session.updated", session: { id: this.#sessionId(payload) } });
				break;
			case "response.created":
				this.#responseActive = true;
				break;
			case "response.done":
				this.#responseActive = false;
				if (this.#responseQueued) {
					this.#responseQueued = false;
					this.#send({ type: "response.create" });
				}
				break;
			case "input_audio_buffer.speech_started":
				this.#interruptPlayback();
				break;
			case "conversation.item.input_audio_transcription.updated":
				if (typeof payload.transcript === "string") {
					this.#emit({ type: "input_transcript.added", item: { text: payload.transcript } });
				}
				break;
			case "conversation.item.input_audio_transcription.delta":
				if (typeof payload.delta === "string") {
					this.#emit({ type: "input_transcript.added", item: { text: payload.delta } });
				}
				break;
			case "conversation.item.input_audio_transcription.completed":
				if (typeof payload.transcript === "string") {
					this.#emit({ type: "turn.done", turn: { role: "user", transcript: payload.transcript } });
				}
				break;
			case "response.output_audio_transcript.delta":
			case "response.audio_transcript.delta":
				if (typeof payload.delta === "string") {
					this.#emit({ type: "output_transcript.added", item: { text: payload.delta } });
				}
				break;
			case "response.output_audio_transcript.done":
			case "response.audio_transcript.done":
				if (typeof payload.transcript === "string") {
					this.#emit({ type: "turn.done", turn: { role: "assistant", transcript: payload.transcript } });
				}
				break;
			case "response.output_audio.delta":
			case "response.audio.delta":
				if (typeof payload.delta === "string") this.#playAudio(payload.delta);
				break;
			case "response.function_call_arguments.done":
				this.#handleFunctionCall(payload);
				break;
			case "error": {
				// Realtime errors are per-event and leave the session open; a fatal one is followed by a close.
				const message = errorMessage(payload);
				this.#lastError = message;
				logger.warn("Live realtime error", { backend: this.#options.label, message });
				break;
			}
		}
	}

	#sessionId(payload: UnknownRecord): string {
		const session = payload.session;
		return isRecord(session) && typeof session.id === "string" ? session.id : "";
	}

	#handleFunctionCall(payload: UnknownRecord): void {
		const callId = typeof payload.call_id === "string" ? payload.call_id : undefined;
		if (!callId || this.#pendingCalls.has(callId)) return;
		if (payload.name !== LIVE_DELEGATE_TOOL_NAME) {
			this.#sendFunctionOutput(callId, `Unknown tool "${String(payload.name)}". Use ${LIVE_DELEGATE_TOOL_NAME}.`);
			this.#requestResponse();
			return;
		}
		const request = parseDelegateArguments(typeof payload.arguments === "string" ? payload.arguments : "");
		if (!request) {
			this.#sendFunctionOutput(callId, "The request was empty; ask what should be done.");
			this.#requestResponse();
			return;
		}
		// A newer request steers the same AgentSession; its result answers the earlier calls too.
		for (const pending of this.#pendingCalls) {
			this.#sendFunctionOutput(pending, "Superseded by a newer request; that request's result covers this one.");
		}
		this.#pendingCalls.clear();
		this.#pendingCalls.add(callId);
		this.#emit({
			type: "delegation.created",
			item: { type: "delegation", target: "client", id: callId, content: [{ type: "input_text", text: request }] },
		});
	}

	#playAudio(base64: string): void {
		const samples = pcm16ToFloat32(base64);
		if (samples.length === 0) return;
		this.#playback ??= this.#options.createPlayback(REALTIME_SAMPLE_RATE);
		this.#playback.write(samples);
		const now = performance.now();
		let at = Math.max(now, this.#playbackEnd);
		for (let start = 0; start < samples.length; start += OUTPUT_LEVEL_WINDOW) {
			const end = Math.min(samples.length, start + OUTPUT_LEVEL_WINDOW);
			let sumSquares = 0;
			for (let index = start; index < end; index += 1) sumSquares += samples[index]! * samples[index]!;
			this.#levels.push([at, Math.sqrt(sumSquares / (end - start))]);
			at += ((end - start) / REALTIME_SAMPLE_RATE) * 1000;
		}
		this.#playbackEnd = at;
		if (!this.#levelTimer) {
			this.#levelTimer = setInterval(() => this.#tickLevels(), OUTPUT_LEVEL_TICK_MS);
			this.#tickLevels();
		}
	}

	#tickLevels(): void {
		const now = performance.now();
		let level: number | undefined;
		while (this.#levelHead < this.#levels.length && this.#levels[this.#levelHead]![0] <= now) {
			level = this.#levels[this.#levelHead]![1];
			this.#levelHead += 1;
		}
		if (level !== undefined) this.#emitLevel(level);
		if (this.#levelHead >= this.#levels.length && now >= this.#playbackEnd) this.#resetLevels();
	}

	#resetLevels(): void {
		clearInterval(this.#levelTimer);
		this.#levelTimer = undefined;
		this.#levels = [];
		this.#levelHead = 0;
		this.#playbackEnd = 0;
		this.#emitLevel(0);
	}

	/** Barge-in: the server cancels its response on detected speech; drop audio already queued locally. */
	#interruptPlayback(): void {
		const playback = this.#playback;
		this.#playback = undefined;
		playback?.stop();
		if (this.#levelTimer) this.#resetLevels();
	}

	#emitLevel(level: number): void {
		try {
			this.#options.callbacks.onLevels(undefined, level);
		} catch {}
	}

	#emit(event: LiveServerEvent): void {
		try {
			this.#options.callbacks.onEvent(event);
		} catch {}
	}

	#reportFailure(message: string): void {
		if ((this.#state !== "connecting" && this.#state !== "connected") || this.#failureReported) return;
		this.#failureReported = true;
		this.#emit({ type: "error", message });
	}

	#send(message: UnknownRecord): void {
		const socket = this.#socket;
		if (this.#state !== "connected" || !socket || socket.readyState !== WebSocket.OPEN) {
			throw new Error(`${this.#options.label} session is not connected`);
		}
		socket.send(JSON.stringify(message));
	}

	#sendFunctionOutput(callId: string, output: string): void {
		this.#send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } });
	}

	/** `response.create` now, or after the in-flight response ends (one active response per session). */
	#requestResponse(): void {
		if (this.#responseActive) {
			this.#responseQueued = true;
			return;
		}
		this.#send({ type: "response.create" });
	}

	pushAudio(samples: Float32Array): void {
		if (this.#state !== "connected" || this.#muted) return;
		for (let index = 0; index < samples.length; index += 1) {
			const sample = Math.max(-1, Math.min(1, samples[index]!));
			this.#input[this.#inputLength] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
			this.#inputLength += 1;
			if (this.#inputLength === this.#input.length) this.#flushInput();
		}
	}

	#flushInput(): void {
		const audio = Buffer.from(this.#input.buffer, 0, this.#inputLength * 2).toString("base64");
		this.#inputLength = 0;
		this.#send({ type: "input_audio_buffer.append", audio });
	}

	async setMuted(muted: boolean): Promise<void> {
		if (this.#muted === muted) return;
		this.#muted = muted;
		this.#inputLength = 0;
		if (muted && this.#state === "connected") this.#send({ type: "input_audio_buffer.clear" });
	}

	async appendProgress(delegationId: string, text: string): Promise<void> {
		if (!this.#pendingCalls.has(delegationId)) return;
		this.#send({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "system",
				content: [
					{
						type: "input_text",
						text: `Silent progress on your in-flight work (context only, never read aloud): ${text}`,
					},
				],
			},
		});
	}

	/** The delegation is an open `delegate` call: it gets an output even when the run answered nothing. */
	async completeDelegation(delegationId: string, finalText: string | undefined): Promise<void> {
		if (!this.#pendingCalls.delete(delegationId)) return;
		this.#sendFunctionOutput(delegationId, finalText ?? "The work finished without a final answer.");
		this.#requestResponse();
	}

	/** Work that reported back outside a pending delegate call: a system note the model relays when it next speaks. */
	async appendUpdate(text: string): Promise<void> {
		this.#send({
			type: "conversation.item.create",
			item: {
				type: "message",
				role: "system",
				content: [
					{
						type: "input_text",
						text: `Work you started earlier reported back. Tell the user about it briefly at the next natural pause; do not interrupt them.\n\n${text}`,
					},
				],
			},
		});
		this.#requestResponse();
	}

	/** Realtime WebSocket providers never send `control.requested`, so there is no result to answer. */
	async sendControlResult(_callId: string, _output: string): Promise<void> {}

	/** Realtime WebSocket providers keep no replaceable live-state snapshot. */
	async updateSessionState(_state: string): Promise<void> {}

	/** Closes the socket; these providers have no graceful usage report to wait for. */
	close(_graceful?: boolean): Promise<void> {
		this.#closePromise ??= this.#close();
		return this.#closePromise;
	}

	async #close(): Promise<void> {
		this.#state = "closing";
		this.#interruptPlayback();
		const socket = this.#socket;
		this.#socket = undefined;
		if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
			socket.close(1000, "done");
		}
		this.#state = "closed";
	}
}
