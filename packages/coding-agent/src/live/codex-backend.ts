import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import type { LiveBackend, LiveBackendCallbacks } from "./backend";
import agentFinalMessageTemplate from "./prompts/agent-final-message.md" with { type: "text" };
import agentUpdateTemplate from "./prompts/agent-update.md" with { type: "text" };
import {
	buildControlResult,
	buildDelegationContextAppend,
	buildResponseSpeak,
	buildSessionContextAppend,
	buildSessionStateUpdate,
	chunkLiveContext,
	type LiveInitialItem,
	type LiveServerEvent,
	type LiveUsage,
} from "./protocol";
import {
	type LiveCall,
	type LiveCodexRelay,
	type LiveEndpoint,
	type LiveHostAudio,
	type LiveProvider,
	LiveTransport,
} from "./transport";
import { VoiceTransport } from "./voice-transport";

/**
 * Configuration for a GPT-Live WebRTC call on Codex or Stencil Cloud, a custom `live.endpoint`, or a gateway
 * relay.
 */
export interface CodexLiveBackendOptions {
	authStorage: AuthStorage;
	/** Custom realtime server; see `LiveTransportOptions.endpoint`. */
	endpoint?: LiveEndpoint;
	/** Codex or Stencil Cloud without an endpoint or relay; see `LiveTransportOptions.provider`. */
	provider?: LiveProvider;
	/** Gateway relaying the Codex call; see `LiveTransportOptions.relay`. */
	relay?: LiveCodexRelay;
	/** Runs the call on Stencil Cloud's Grok Voice over a socket instead of WebRTC; see {@link VoiceTransport}. */
	grokVoice?: boolean;
	sessionId: string;
	instructions: string;
	/** Voice id or display name; unset uses the account's selected voice. */
	voice?: string;
	/** Earlier conversation the session starts with. */
	initialItems?: readonly LiveInitialItem[];
	/** Devices and microphone processing of the native peer; see `LiveTransportOptions.hostAudio`. */
	hostAudio?: LiveHostAudio;
	callbacks: LiveBackendCallbacks;
	/** Caller-owned or remote viewer WebRTC offer; see `LiveTransportOptions.sdpOffer`. */
	sdpOffer?: string;
	/** Aborts a call that is still connecting; see `LiveTransportOptions.signal`. */
	signal?: AbortSignal;
}

/**
 * `/live` over WebRTC on Codex, a custom `live.endpoint` or a gateway relay: native Opus media (the
 * native peer owns the microphone) plus the Frameless Bidi sideband, delegating through
 * server-created `delegation.created` items and `delegation.context.append` results. Stencil Cloud's
 * Grok Voice takes the same messages over its own audio socket.
 */
export class CodexLiveBackend implements LiveBackend {
	readonly inputSampleRate = undefined;
	readonly #transport: LiveCall;
	/** A custom `live.endpoint` speaks short prose answers itself (`response.speak`). */
	readonly #directSpeech: boolean;
	/** `text` as the appends the call takes: Grok Voice gets it whole, since each append is billed. */
	readonly #contextChunks: (text: string) => string[];

	constructor(options: CodexLiveBackendOptions) {
		const { callbacks, grokVoice, ...rest } = options;
		this.#directSpeech = options.endpoint !== undefined;
		this.#contextChunks = grokVoice ? text => [text] : chunkLiveContext;
		const transportOptions = {
			...rest,
			callbacks: {
				onEvent: (event: LiveServerEvent) => callbacks.onEvent(event),
				onLevels: (input: number, output: number) => callbacks.onLevels(input, output),
			},
		};
		this.#transport = grokVoice ? new VoiceTransport(transportOptions) : new LiveTransport(transportOptions);
	}

	get sdpAnswer(): string | undefined {
		return this.#transport.sdpAnswer;
	}

	get voice(): string | undefined {
		return this.#transport.voice;
	}

	get usage(): { usage: LiveUsage; final: boolean } | undefined {
		return this.#transport.usage;
	}

	connect(): Promise<void> {
		return this.#transport.connect();
	}

	/** The native peer captures the microphone; there is nothing to push. */
	pushAudio(_samples: Float32Array): void {}

	setMuted(muted: boolean): Promise<void> {
		return this.#transport.setMuted(muted);
	}

	async appendProgress(delegationId: string, text: string): Promise<void> {
		for (const chunk of this.#contextChunks(text)) {
			await this.#transport.send(buildDelegationContextAppend(delegationId, chunk, "commentary"));
		}
	}

	async completeDelegation(delegationId: string, finalText: string | undefined): Promise<void> {
		// A server-created delegation needs no closing item: without an answer there is nothing to append.
		if (finalText === undefined) return;
		// Custom endpoints with a direct-TTS fast path speak the agent's already-spoken-prose
		// reply immediately without a second LLM round-trip; Codex keeps its chunked context append.
		if (this.#directSpeech && finalText.length <= 600 && !finalText.includes("```")) {
			await this.#transport.send(buildResponseSpeak(finalText, delegationId));
			return;
		}
		const finalContext = prompt.render(agentFinalMessageTemplate, { message: finalText });
		for (const chunk of this.#contextChunks(finalContext)) {
			await this.#transport.send(buildDelegationContextAppend(delegationId, chunk));
		}
	}

	async appendUpdate(text: string): Promise<void> {
		const update = prompt.render(agentUpdateTemplate, { message: text });
		for (const chunk of this.#contextChunks(update)) {
			await this.#transport.send(buildSessionContextAppend(chunk, "speakable"));
		}
	}

	sendControlResult(callId: string, output: string): Promise<void> {
		return this.#transport.send(buildControlResult(callId, output));
	}

	updateSessionState(state: string): Promise<void> {
		return this.#transport.send(buildSessionStateUpdate(state));
	}

	close(graceful = false): Promise<void> {
		return this.#transport.close(graceful);
	}
}
