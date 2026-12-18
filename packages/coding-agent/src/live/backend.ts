import type { LiveServerEvent, LiveUsage } from "./protocol";

/** Events a live backend reports to the session controller. */
export interface LiveBackendCallbacks {
	/** Normalized realtime event (`delegation.created` for hand-offs, `error` for fatal failures). */
	onEvent(event: LiveServerEvent): void;
	/**
	 * RMS levels in `[0, 1]`, roughly every 50 ms: the speaker's, and the microphone's (after
	 * processing) when the backend's media peer owns the microphone; otherwise the controller
	 * measures the microphone itself.
	 */
	onLevels(input: number | undefined, output: number): void;
}

/** Speaker sink for backends that receive assistant audio as PCM (WebRTC backends render it natively). */
export interface LivePlayback {
	/** Queue mono `f32` samples in playback order. */
	write(samples: Float32Array): void;
	/** Stop immediately and discard queued audio. */
	stop(): void;
}

/** Opens a speaker sink at the given sample rate. */
export type LivePlaybackFactory = (sampleRate: number) => LivePlayback;

/**
 * One realtime voice provider behind `LiveSessionController`. The controller owns the AgentSession
 * hand-off, transcripts and media routes; the backend owns the wire and assistant audio.
 */
export interface LiveBackend {
	/**
	 * Microphone sample rate `pushAudio` expects; undefined when the backend's media peer (the native
	 * WebRTC peer, a remote viewer, or a caller-owned peer) captures the microphone itself.
	 */
	readonly inputSampleRate: number | undefined;
	/** SDP answer for a caller-owned or remote WebRTC peer, when the backend signaled one. */
	readonly sdpAnswer: string | undefined;
	/** Voice the call opened with; undefined is the provider's (or account's) default. */
	readonly voice: string | undefined;
	/** Latest usage snapshot the provider reported; only a `final` one is the call's total. */
	readonly usage: { usage: LiveUsage; final: boolean } | undefined;
	/** Open the call and resolve once it accepts audio and context. */
	connect(): Promise<void>;
	/** Queue mono `f32` microphone PCM at {@link inputSampleRate}. */
	pushAudio(samples: Float32Array): void;
	/** Mute or unmute microphone transmission. */
	setMuted(muted: boolean): Promise<void>;
	/** Silent progress of the delegation `delegationId`, for conversational continuity. */
	appendProgress(delegationId: string, text: string): Promise<void>;
	/** Finish a delegation with the agent's final visible answer (`undefined` when its run produced none). */
	completeDelegation(delegationId: string, finalText: string | undefined): Promise<void>;
	/** An answer no pending delegation awaits, for the voice to relay at the next natural pause. */
	appendUpdate(text: string): Promise<void>;
	/** Answer a server's `control.requested` action (abort, steer, follow_up, status) with its outcome. */
	sendControlResult(callId: string, output: string): Promise<void>;
	/** Replace the server's snapshot of the agent's live state (running and recent tools, pending requests). */
	updateSessionState(state: string): Promise<void>;
	/** End the call and release media; `graceful` first asks the provider for its final usage. Safe to call repeatedly. */
	close(graceful?: boolean): Promise<void>;
}
