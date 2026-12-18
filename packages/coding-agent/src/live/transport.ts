import { type AuthStorage, type OAuthAccess, withOAuthAccess } from "@oh-my-pi/pi-ai";
import { getProxyForUrl, wrapFetchForProxy } from "@oh-my-pi/pi-ai/utils/proxy";
import {
	CODEX_BASE_URL,
	ensureCodexClientVersion,
	getCodexAccountId,
	OPENAI_HEADERS,
} from "@oh-my-pi/pi-catalog/wire/codex";
import {
	buildCodexLiveSidebandUrl,
	CODEX_LIVE_SIGNALING_URL,
	codexLiveHeaders,
	parseCodexLiveCallId,
} from "@oh-my-pi/pi-catalog/wire/codex-live";
import { LiveWebRtcPeer } from "@oh-my-pi/pi-natives";
import { $env, isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import type { ScopeLike } from "../config/registry";
import { resolveConfigValue } from "../config/resolve-config-value";
import { generateCodexAttestation } from "./attestation";
import {
	buildLiveSessionPayload,
	buildLiveSessionUpdate,
	buildSessionClose,
	type LiveClientMessage,
	type LiveInitialItem,
	type LiveServerEvent,
	type LiveUsage,
	parseLiveServerEvent,
} from "./protocol";
import { cfgLiveApiKey, cfgLiveEndpoint } from "./settings";
import { LIVE_VOICE_OPTIONS, type LiveVoice, matchLiveVoice } from "./voices";

/** The account's live voices, as the Codex voice picker lists them. */
const VOICES_URL = `${CODEX_BASE_URL}/settings/voices?voice_mode=wingman`;
const MAX_ERROR_BODY_LENGTH = 2_048;
const SIDEBAND_CONNECT_ATTEMPTS = 5;
const SIDEBAND_CONNECT_TIMEOUT_MS = 15_000;
const SIDEBAND_USAGE_TIMEOUT_MS = 1_000;
/** Realtime-compatible endpoints may not implement GPT-Live graceful close. */
const SIDEBAND_UNADVERTISED_USAGE_TIMEOUT_MS = 250;
const LIVE_PROVIDER = "openai-codex";
/** Proxy scope of a custom live endpoint: `PI_PROXY_LIVE`, else `PI_PROXY`, else the standard variables. */
const LIVE_ENDPOINT_PROXY = "live";
const MAX_ENDPOINT_REDIRECTS = 5;

type Lifecycle = "idle" | "connecting" | "connected" | "closing" | "closed";

/** A custom realtime server that replaces Codex for live calls (the `live.endpoint` setting). */
export interface LiveEndpoint {
	/** Base URL the OpenAI Realtime WebRTC paths hang off, e.g. `http://127.0.0.1:8080/v1`. */
	baseUrl: string;
	/** Resolved bearer key, sent only to this endpoint. */
	apiKey?: string;
}

/**
 * An OpenAI-compatible gateway relaying the Codex call with its own `openai-codex` login (a live model
 * like `bifrost/team-gateway/openai-codex/live`): Codex's signaling body, events and voices, the gateway's
 * URLs and key. The caller needs no Codex login.
 */
export interface LiveCodexRelay {
	/** Gateway base URL the realtime paths hang off, e.g. `https://gateway.example.com/v1`. */
	baseUrl: string;
	/** Model the gateway routes to Codex, sent as `?model=`, e.g. `team-gateway/openai-codex/live`. */
	model: string;
	/** The gateway's own credentials and provider headers, never Codex credentials. */
	headers: Record<string, string>;
	/** omp provider of the gateway; names the proxy scope. */
	provider: string;
}

/**
 * The custom endpoint live calls use, with `live.apiKey` resolved like other configured secrets
 * (literal, environment variable name, or `!command`); `undefined` when `live.endpoint` is empty,
 * so calls go to Codex.
 */
export async function resolveLiveEndpoint(scope: ScopeLike): Promise<LiveEndpoint | undefined> {
	const baseUrl = cfgLiveEndpoint.get(scope)?.trim();
	if (!baseUrl) return undefined;
	const keyConfig = cfgLiveApiKey.get(scope)?.trim();
	if (!keyConfig) return { baseUrl };
	const apiKey = await resolveConfigValue(keyConfig);
	if (!apiKey) throw new Error("live.apiKey resolved to no key: its command failed or printed nothing");
	return { baseUrl, apiKey };
}

/** Where and with which credentials the call's sideband WebSocket connects. */
interface LiveSideband {
	url: string;
	headers: Record<string, string>;
	proxyScope: string;
}

interface LiveSignalingResult {
	answer: string;
	sideband: LiveSideband;
}

/** A non-Codex signaling server (custom endpoint or relay) and how its sideband is reached. */
interface LiveSignalingTarget {
	url: string;
	/** Request headers: {@link credentials} plus the body's content type. */
	headers: Record<string, string>;
	body: string;
	/** The server's own key and provider headers, sent again on the sideband. */
	credentials: Record<string, string>;
	sidebandUrl(callId: string): string;
	proxyScope: string;
}

class LiveSignalingError extends Error {
	status: number;
	errorMessage: string;

	constructor(status: number, message: string) {
		super(message);
		this.name = "LiveSignalingError";
		this.status = status;
		this.errorMessage = message;
	}
}

/** Callbacks emitted by the live WebRTC transport. */
export interface LiveTransportCallbacks {
	onEvent(event: LiveServerEvent): void;
	/** The native peer's microphone (after processing) and speaker RMS levels in [0, 1]. */
	onLevels(input: number, output: number): void;
}

/** The native peer's devices and microphone processing (all processing on unless turned off). */
export interface LiveHostAudio {
	/** Microphone id from `listAudioDevices().inputs`; unset captures from the system default. */
	inputDeviceId?: string;
	/** Speaker id from `listAudioDevices().outputs`; unset plays through the system default. */
	outputDeviceId?: string;
	echoCancellation?: boolean;
	noiseSuppression?: boolean;
	autoGain?: boolean;
}

/** Configuration required to establish a live call. */
export interface LiveTransportOptions {
	authStorage: AuthStorage;
	/** Custom realtime server; unset signals Codex with the session's ChatGPT (Codex) login. */
	endpoint?: LiveEndpoint;
	/** Gateway relaying the Codex call; takes precedence over {@link endpoint} and the local login. */
	relay?: LiveCodexRelay;
	sessionId: string;
	instructions: string;
	/**
	 * Voice id or display name; unset uses the account's selected voice. Codex resolves it against the
	 * account's voice list, failing the connect when it names no voice there; a custom endpoint gets it as is.
	 */
	voice?: string;
	/** Earlier conversation the session starts with. */
	initialItems?: readonly LiveInitialItem[];
	/** Devices and microphone processing of the native peer (no {@link sdpOffer}), which owns the microphone. */
	hostAudio?: LiveHostAudio;
	callbacks: LiveTransportCallbacks;
	signal?: AbortSignal;
	/**
	 * SDP offer from a caller-owned WebRTC peer (one Opus audio track plus an `oai-events`
	 * data channel). When set, no native peer is created: the caller's peer carries the audio,
	 * {@link LiveTransport.sdpAnswer} holds the answer to apply to it, and this transport
	 * keeps only the sideband.
	 */
	sdpOffer?: string;
}

/** Appends `path` to the endpoint base's path, keeping its query (`…/v1` → `…/v1/realtime`). */
function liveEndpointUrl(baseUrl: string, path: string): URL {
	const url = new URL(baseUrl);
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
	return url;
}

/** The custom endpoint's signaling URL: `{base}/realtime/calls`. */
export function liveEndpointCallsUrl(baseUrl: string): string {
	return liveEndpointUrl(baseUrl, "realtime/calls").toString();
}

/** The custom endpoint's sideband URL: `{base as ws(s)}/realtime?call_id=<id>`. */
export function liveEndpointSidebandUrl(baseUrl: string, callId: string): string {
	const url = liveEndpointUrl(baseUrl, "realtime");
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.searchParams.set("call_id", callId);
	return url.toString();
}

/** Extracts the call ID a custom endpoint names as the last path segment of its Location header. */
export function parseLiveEndpointCallId(location: string | null): string | undefined {
	const segment = location
		?.split(/[?#]/, 1)[0]
		?.split("/")
		.filter(part => part.length > 0)
		.at(-1);
	if (!segment) return undefined;
	try {
		return decodeURIComponent(segment) || undefined;
	} catch {
		return undefined;
	}
}

/** Headers a custom endpoint receives: its own bearer key, never Codex credentials. */
export function liveEndpointHeaders(endpoint: LiveEndpoint): Record<string, string> {
	return endpoint.apiKey ? { Authorization: `Bearer ${endpoint.apiKey}` } : {};
}

/** The relay's signaling URL: `{base}/realtime/calls?model=<model>`. */
export function liveRelayCallsUrl(relay: LiveCodexRelay): string {
	const url = liveEndpointUrl(relay.baseUrl, "realtime/calls");
	url.searchParams.set("model", relay.model);
	return url.toString();
}

/** The relay's sideband URL: `{base as ws(s)}/realtime?call_id=<id>&model=<model>`. */
export function liveRelaySidebandUrl(relay: LiveCodexRelay, callId: string): string {
	const url = new URL(liveEndpointSidebandUrl(relay.baseUrl, callId));
	url.searchParams.set("model", relay.model);
	return url.toString();
}

/** The account's ChatGPT bearer and, when known, its account id. */
function codexAccountHeaders(access: OAuthAccess): Record<string, string> {
	const headers: Record<string, string> = { Authorization: `Bearer ${access.accessToken}` };
	const accountId = access.accountId ?? getCodexAccountId(access.accessToken);
	if (accountId) headers[OPENAI_HEADERS.ACCOUNT_ID] = accountId;
	return headers;
}

/**
 * The voice id a relayed Codex call asks for: the relay cannot read the account's voice list, so a
 * voice Codex lists by default maps to its id (`sol` is `glimmer`) and any other name passes as is.
 */
function relayVoiceId(requested: string): string {
	try {
		return matchLiveVoice(
			requested,
			LIVE_VOICE_OPTIONS.map(({ value, label }) => ({ voice: value, name: label })),
		);
	} catch {
		return requested;
	}
}

/** Voices of a `/settings/voices` response, skipping malformed entries. */
function parseLiveVoices(body: unknown): LiveVoice[] {
	const voices: LiveVoice[] = [];
	if (!isRecord(body) || !Array.isArray(body.voices)) return voices;
	for (const entry of body.voices) {
		if (!isRecord(entry) || typeof entry.voice !== "string") continue;
		voices.push({ voice: entry.voice, name: typeof entry.name === "string" ? entry.name : entry.voice });
	}
	return voices;
}

function boundedErrorBody(body: string, statusText: string): string {
	const normalized = body.trim().replaceAll(/\s+/g, " ");
	if (!normalized) return statusText || "empty response body";
	if (normalized.length <= MAX_ERROR_BODY_LENGTH) return normalized;
	return `${normalized.slice(0, MAX_ERROR_BODY_LENGTH)}…`;
}

function abortReason(signal: AbortSignal | undefined): Error {
	if (signal?.reason instanceof Error) return signal.reason;
	return new DOMException("Live connection aborted", "AbortError");
}

/**
 * WebRTC transport for a Frameless Bidi live session on Codex or a custom endpoint, with a native
 * or caller-owned media peer.
 */
export class LiveTransport {
	readonly #options: LiveTransportOptions;
	/** Prefix of user-facing errors: which server the call talks to. */
	readonly #label: string;
	#peer: LiveWebRtcPeer | undefined;
	#sdpAnswer: string | undefined;
	readonly #realtimeSessionId = crypto.randomUUID();
	/** Codex's per-call voice session id, sent on signaling and the sideband. */
	readonly #voiceSessionId = crypto.randomUUID();
	/** Voice id the session was opened with; unset leaves the account's selected voice. */
	#voice: string | undefined;
	#sideband: Bun.WebSocket | undefined;
	#state: Lifecycle = "idle";
	#connectPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#usage: { usage: LiveUsage; final: boolean } | undefined;
	#finishUsageWait: (() => void) | undefined;
	#sendTail: Promise<void> = Promise.resolve();
	#muted = false;
	#unexpectedFailureReported = false;
	readonly #abortListener: () => void;

	constructor(options: LiveTransportOptions) {
		this.#options = options;
		this.#label = options.relay
			? `Codex live via ${options.relay.provider}`
			: options.endpoint
				? "Live endpoint"
				: "Codex live";
		this.#abortListener = () => {
			this.#finishUsageWait?.();
			void this.close();
		};
		if (!options.signal?.aborted) options.signal?.addEventListener("abort", this.#abortListener, { once: true });
	}

	/** SDP answer for the caller's peer once a {@link LiveTransportOptions.sdpOffer} call has been signaled. */
	get sdpAnswer(): string | undefined {
		return this.#sdpAnswer;
	}

	/** Voice id the call was opened with, once signaled; unset when the account's selected voice is used. */
	get voice(): string | undefined {
		return this.#voice;
	}

	/** Latest provider snapshot; only a valid `session.closed` report confirms a final total. */
	get usage(): { usage: LiveUsage; final: boolean } | undefined {
		return this.#usage;
	}

	/** Establish the media peer, signal the call, and wait for the data channel or sideband. */
	connect(): Promise<void> {
		if (this.#state === "connected") return Promise.resolve();
		if (this.#connectPromise) return this.#connectPromise;
		if (this.#state === "closing" || this.#state === "closed")
			return Promise.reject(new Error("Live transport is closed"));
		if (this.#options.signal?.aborted) return Promise.reject(abortReason(this.#options.signal));
		this.#state = "connecting";
		const operation = this.#connect().catch(async error => {
			await this.close();
			throw error;
		});
		this.#connectPromise = operation;
		return operation;
	}

	async #connect(): Promise<void> {
		let offer = this.#options.sdpOffer;
		let peer: LiveWebRtcPeer | undefined;
		if (offer === undefined) {
			peer = this.#createPeer();
			this.#peer = peer;
			offer = await peer.createOffer();
		}
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		const signaling = await this.#signal(offer);
		if (peer) {
			await peer.acceptAnswer(signaling.answer);
			peer.setMuted(this.#muted);
			await peer.waitForOpen();
		} else {
			this.#sdpAnswer = signaling.answer;
		}
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		await this.#connectSideband(signaling.sideband);
		if (this.#state !== "connecting") throw abortReason(this.#options.signal);
		// A custom endpoint got the bare SDP: the session configuration follows on the sideband.
		if (this.#options.endpoint && !this.#options.relay) {
			const update = buildLiveSessionUpdate(this.#options.instructions, {
				voice: this.#voice,
				initialItems: this.#options.initialItems,
			});
			this.#sideband?.send(JSON.stringify(update));
		}
		this.#state = "connected";
	}

	#createPeer(): LiveWebRtcPeer {
		return new LiveWebRtcPeer(
			(error, payload) => {
				if (error) {
					this.#reportFailure(error.message);
				} else {
					this.#handleServerEvent(payload);
				}
			},
			(error, levels) => {
				if (error) {
					this.#reportFailure(error.message);
				} else {
					this.#handleLevels(levels.input, levels.output);
				}
			},
			(error, message) => this.#reportFailure(error?.message ?? message),
			// Diagnostic WAV dumps (decoded + rendered speaker audio, raw + processed microphone) per call.
			{ ...this.#options.hostAudio, audioDumpDir: $env.PI_LIVE_AUDIO_DUMP || undefined },
		);
	}

	async #signal(offer: string): Promise<LiveSignalingResult> {
		const requestedVoice = this.#options.voice?.trim() || undefined;
		const { relay, endpoint } = this.#options;
		if (relay) {
			this.#voice = requestedVoice && relayVoiceId(requestedVoice);
			return await this.#signalServer({
				url: liveRelayCallsUrl(relay),
				headers: { ...relay.headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					sdp: offer,
					session: buildLiveSessionPayload(this.#options.instructions, {
						voice: this.#voice,
						initialItems: this.#options.initialItems,
					}),
				}),
				credentials: relay.headers,
				sidebandUrl: callId => liveRelaySidebandUrl(relay, callId),
				proxyScope: relay.provider,
			});
		}
		if (endpoint) {
			this.#voice = requestedVoice;
			const credentials = liveEndpointHeaders(endpoint);
			return await this.#signalServer({
				url: liveEndpointCallsUrl(endpoint.baseUrl),
				headers: { ...credentials, "Content-Type": "application/sdp" },
				body: offer,
				credentials,
				sidebandUrl: callId => liveEndpointSidebandUrl(endpoint.baseUrl, callId),
				proxyScope: LIVE_ENDPOINT_PROXY,
			});
		}
		const attestation = generateCodexAttestation();
		return await withOAuthAccess(
			this.#options.authStorage,
			LIVE_PROVIDER,
			async access => {
				// Only a configured voice costs the voice-list round trip, overlapping the attestation.
				if (requestedVoice) this.#voice = matchLiveVoice(requestedVoice, await this.#fetchVoices(access));
				return await this.#signalWithAccess(offer, access, await attestation);
			},
			{
				sessionId: this.#options.sessionId,
				signal: this.#options.signal,
				missingAccessMessage: "No Codex OAuth credential is available for a live call.",
			},
		);
	}

	async #fetchVoices(access: OAuthAccess): Promise<LiveVoice[]> {
		const fetchImpl = wrapFetchForProxy(fetch, LIVE_PROVIDER);
		const response = await fetchImpl(VOICES_URL, {
			headers: { ...codexAccountHeaders(access), Accept: "application/json" },
			signal: this.#options.signal,
		});
		const body = await response.text();
		if (!response.ok) {
			const detail = boundedErrorBody(body, response.statusText);
			throw new LiveSignalingError(response.status, `Codex live voice list failed (${response.status}): ${detail}`);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			throw new LiveSignalingError(response.status, "Codex live voice list returned invalid JSON");
		}
		return parseLiveVoices(parsed);
	}

	async #signalWithAccess(
		offer: string,
		access: OAuthAccess,
		attestation: string | undefined,
	): Promise<LiveSignalingResult> {
		await ensureCodexClientVersion(fetch, this.#options.signal);
		const headers = new Headers({
			...this.#codexHeaders(access, attestation),
			Accept: "*/*",
			"Content-Type": "application/json",
		});
		const fetchImpl = wrapFetchForProxy(fetch, LIVE_PROVIDER);
		this.#options.signal?.throwIfAborted();
		const response = await fetchImpl(CODEX_LIVE_SIGNALING_URL, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sdp: offer,
				session: buildLiveSessionPayload(this.#options.instructions, {
					voice: this.#voice,
					initialItems: this.#options.initialItems,
				}),
			}),
			signal: this.#options.signal,
		});
		const responseBody = await response.text();
		if (!response.ok) {
			const detail = boundedErrorBody(responseBody, response.statusText);
			throw new LiveSignalingError(response.status, `Codex live signaling failed (${response.status}): ${detail}`);
		}
		const answer = responseBody;
		if (!answer.trim())
			throw new LiveSignalingError(response.status, "Codex live signaling returned an empty SDP answer");
		const callId = parseCodexLiveCallId(response.headers.get("location"));
		if (!callId) {
			throw new LiveSignalingError(response.status, "Codex live signaling returned no valid call ID");
		}
		logger.debug("Live signaling succeeded", { callId, server: CODEX_LIVE_SIGNALING_URL });
		const sideband = {
			url: buildCodexLiveSidebandUrl(callId),
			headers: this.#codexHeaders(access, attestation),
			proxyScope: LIVE_PROVIDER,
		};
		return { answer, sideband };
	}

	#codexHeaders(access: OAuthAccess, attestation: string | undefined): Record<string, string> {
		return codexLiveHeaders({
			accessToken: access.accessToken,
			accountId: access.accountId,
			sessionId: this.#options.sessionId,
			realtimeSessionId: this.#realtimeSessionId,
			voiceSessionId: this.#voiceSessionId,
			attestation,
		});
	}

	/**
	 * Signals a custom endpoint or relay: its own key only, and only same-origin 307/308 redirects
	 * followed, so the key never leaves its origin.
	 */
	async #signalServer(target: LiveSignalingTarget): Promise<LiveSignalingResult> {
		let url = new URL(target.url);
		const origin = url.origin;
		for (let redirects = 0; ; redirects++) {
			this.#options.signal?.throwIfAborted();
			const response = await fetch(url, {
				method: "POST",
				headers: target.headers,
				body: target.body,
				redirect: "manual",
				proxy: getProxyForUrl(target.proxyScope, url),
				signal: this.#options.signal,
			});
			const location = response.headers.get("location");
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel();
				const target = location ? new URL(location, url) : undefined;
				const preservesPost = response.status === 307 || response.status === 308;
				if (!target || !preservesPost || target.origin !== origin || redirects >= MAX_ENDPOINT_REDIRECTS) {
					throw new LiveSignalingError(
						response.status,
						`${this.#label} signaling was redirected (${response.status}) to ${location ?? "nowhere"}; ` +
							"only same-origin 307/308 redirects are followed",
					);
				}
				url = target;
				continue;
			}
			const answer = await response.text();
			if (!response.ok) {
				const detail = boundedErrorBody(answer, response.statusText);
				throw new LiveSignalingError(
					response.status,
					`${this.#label} signaling failed (${response.status}): ${detail}`,
				);
			}
			if (!answer.trim()) {
				throw new LiveSignalingError(response.status, `${this.#label} signaling returned an empty SDP answer`);
			}
			const callId = parseLiveEndpointCallId(location);
			if (!callId) {
				throw new LiveSignalingError(response.status, `${this.#label} signaling returned no call ID in Location`);
			}
			logger.debug("Live signaling succeeded", { callId, server: url.origin });
			const sideband = {
				url: target.sidebandUrl(callId),
				headers: target.credentials,
				proxyScope: target.proxyScope,
			};
			return { answer, sideband };
		}
	}

	async #connectSideband(sideband: LiveSideband): Promise<void> {
		let failure = new Error(`${this.#label} sideband connection failed`);
		for (let attempt = 0; attempt < SIDEBAND_CONNECT_ATTEMPTS; attempt++) {
			this.#options.signal?.throwIfAborted();
			try {
				await this.#openSideband(sideband);
				return;
			} catch (cause) {
				failure = toError(cause);
				if (this.#options.signal?.aborted) throw abortReason(this.#options.signal);
				if (attempt + 1 < SIDEBAND_CONNECT_ATTEMPTS) await Bun.sleep(200 * 2 ** attempt);
			}
		}
		throw failure;
	}

	async #openSideband(sideband: LiveSideband): Promise<void> {
		const options = {
			headers: sideband.headers,
			proxy: getProxyForUrl(sideband.proxyScope, new URL(sideband.url)),
		} satisfies Bun.WebSocketOptions;
		const socket: Bun.WebSocket = Reflect.construct(WebSocket, [sideband.url, options]);
		socket.binaryType = "nodebuffer";
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		let opened = false;
		let settled = false;
		let timeout: NodeJS.Timeout | undefined;
		const cleanup = (): void => {
			if (timeout) {
				clearTimeout(timeout);
				timeout = undefined;
			}
			this.#options.signal?.removeEventListener("abort", onAbort);
		};
		const rejectConnect = (error: Error): void => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onAbort = (): void => {
			socket.close(1000, "aborted");
			rejectConnect(abortReason(this.#options.signal));
		};
		socket.onopen = () => {
			if (settled) {
				socket.close(1000, "stale");
				return;
			}
			opened = true;
			settled = true;
			cleanup();
			this.#sideband = socket;
			resolve();
		};
		socket.onmessage = event => {
			if (typeof event.data !== "string") {
				this.#reportFailure(`${this.#label} sideband returned an unexpected binary frame.`);
				return;
			}
			this.#handleSidebandEvent(event.data);
		};
		socket.onerror = event => {
			const detail = event instanceof ErrorEvent && event.message ? `: ${event.message}` : "";
			if (!opened) {
				rejectConnect(new Error(`${this.#label} sideband connection failed${detail}`));
				socket.close(1011, "connection failed");
				return;
			}
			this.#reportFailure(`${this.#label} sideband failed${detail}`);
		};
		socket.onclose = event => {
			if (!opened) {
				rejectConnect(new Error(`${this.#label} sideband closed before connecting (${event.code})`));
				return;
			}
			if (this.#sideband !== socket) return;
			this.#sideband = undefined;
			this.#finishUsageWait?.();
			if (this.#state === "connecting" || this.#state === "connected") {
				const detail = event.reason ? `: ${event.reason}` : "";
				this.#reportFailure(`${this.#label} sideband closed (${event.code})${detail}`);
			}
		};
		if (this.#options.signal?.aborted) {
			onAbort();
		} else {
			this.#options.signal?.addEventListener("abort", onAbort, { once: true });
			timeout = setTimeout(() => {
				socket.close(1000, "connect timeout");
				rejectConnect(new Error(`${this.#label} sideband connection timed out`));
			}, SIDEBAND_CONNECT_TIMEOUT_MS);
			timeout.unref?.();
		}
		await promise;
	}

	#handleSidebandEvent(payload: string): void {
		if (this.#state === "closed") return;
		const event = parseLiveServerEvent(payload);
		if (event) this.#dispatchEvent(event);
	}

	#handleServerEvent(payload: string): void {
		if (this.#state === "closed") return;
		const event = parseLiveServerEvent(payload);
		// Prefer a single source for cumulative updates, but a final snapshot can come from either channel.
		if (
			event &&
			(event.type === "error" || event.type === "session.closed" || this.#sideband?.readyState !== WebSocket.OPEN)
		) {
			this.#dispatchEvent(event);
		}
	}

	#dispatchEvent(event: LiveServerEvent): void {
		if (event.type === "session.usage.updated" || event.type === "session.closed") {
			if (!this.#usage?.final) {
				this.#usage = { usage: event.usage, final: event.type === "session.closed" };
			}
			if (event.type === "session.closed") this.#finishUsageWait?.();
			return;
		}
		if (this.#state === "closing") {
			if (event.type === "error") this.#finishUsageWait?.();
			return;
		}
		try {
			this.#options.callbacks.onEvent(event);
		} catch {}
	}

	#handleLevels(input: number, output: number): void {
		if (this.#state !== "connected") return;
		const clamp = (level: number): number => (Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0);
		try {
			this.#options.callbacks.onLevels(clamp(input), clamp(output));
		} catch {}
	}

	#reportFailure(message: string): void {
		if (this.#state === "closing") {
			this.#finishUsageWait?.();
			return;
		}
		if ((this.#state !== "connecting" && this.#state !== "connected") || this.#unexpectedFailureReported) {
			return;
		}
		this.#unexpectedFailureReported = true;
		try {
			this.#options.callbacks.onEvent({ type: "error", message });
		} catch {}
	}

	/** Serialize one Frameless Bidi control message onto the call's sideband WebSocket. */
	send(message: LiveClientMessage): Promise<void> {
		const operation = this.#sendTail.then(() => {
			if (this.#state !== "connected") throw new Error("Live transport is not connected");
			const sideband = this.#sideband;
			if (!sideband || sideband.readyState !== WebSocket.OPEN) {
				throw new Error(`${this.#label} sideband is not connected`);
			}
			sideband.send(JSON.stringify(message));
		});
		this.#sendTail = operation.catch(() => {});
		return operation;
	}

	/** Silence or restore the native peer's microphone (it sends silence frames while muted). */
	async setMuted(muted: boolean): Promise<void> {
		this.#muted = muted;
		if (this.#state === "connected") this.#peer?.setMuted(muted);
	}

	/** Optionally ask the server for final usage before tearing down both connections. */
	close(graceful = false): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		const shouldRequestFinal = graceful && this.#state === "connected" && !this.#options.signal?.aborted;
		this.#state = "closing";
		this.#closePromise = this.#close(shouldRequestFinal);
		return this.#closePromise;
	}

	async #requestFinalUsage(sideband: Bun.WebSocket): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#finishUsageWait = resolve;
		const timeout = setTimeout(
			resolve,
			this.#options.endpoint && !this.#options.relay && !this.#usage
				? SIDEBAND_UNADVERTISED_USAGE_TIMEOUT_MS
				: SIDEBAND_USAGE_TIMEOUT_MS,
		);
		try {
			sideband.send(JSON.stringify(buildSessionClose()));
			await promise;
		} finally {
			clearTimeout(timeout);
			this.#finishUsageWait = undefined;
		}
	}

	async #close(shouldRequestFinal: boolean): Promise<void> {
		const sideband = this.#sideband;
		const peer = this.#peer;
		try {
			if (shouldRequestFinal && !this.#usage?.final && sideband?.readyState === WebSocket.OPEN) {
				await this.#requestFinalUsage(sideband);
			}
		} finally {
			this.#options.signal?.removeEventListener("abort", this.#abortListener);
			this.#sideband = undefined;
			this.#peer = undefined;
			this.#state = "closed";
			if (sideband && (sideband.readyState === WebSocket.OPEN || sideband.readyState === WebSocket.CONNECTING)) {
				sideband.close(1000, "done");
			}
			if (peer) {
				try {
					await peer.close();
				} catch {}
				logger.info("Live audio stats", { ...peer.stats() });
			}
		}
	}
}
