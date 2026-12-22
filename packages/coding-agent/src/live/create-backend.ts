import { getProxyForUrl } from "@oh-my-pi/pi-ai/utils/proxy";
import { kNoAuth, type ModelRegistry } from "../config/model-registry";
import type { LiveBackend, LiveBackendCallbacks, LivePlaybackFactory } from "./backend";
import { CodexLiveBackend } from "./codex-backend";
import { type LiveModelSelection, OPERA_LIVE_PROVIDER, XAI_LIVE_PROVIDERS } from "./models";
import { RealtimeWsBackend } from "./realtime-ws";
import type { LiveInitialItem } from "./protocol";
import type { LiveCodexRelay, LiveEndpoint, LiveHostAudio, LiveProvider } from "./transport";
import { STENCIL_VOICE_MODEL } from "./voice-protocol";

const XAI_REALTIME_BASE_URL = "https://api.x.ai/v1";
const OPENAI_REALTIME_BASE_URL = "https://api.openai.com/v1";
/** Default opera-shim endpoint (`OPERA_NEON_BASE_URL` overrides it). */
const OPERA_NEON_DEFAULT_BASE_URL = "http://127.0.0.1:8787/v1";

/** The opera-shim `/v1` base: an explicit URL, else `OPERA_NEON_BASE_URL`, else the local default. */
function resolveOperaNeonBaseUrl(baseUrl?: string): string {
	return (baseUrl?.trim() || Bun.env.OPERA_NEON_BASE_URL?.trim() || OPERA_NEON_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** Inputs for opening the backend a `live.model` selection names. */
export interface CreateLiveBackendOptions {
	selection: LiveModelSelection;
	/** Resolves provider credentials, base URLs and headers. */
	registry: Pick<ModelRegistry, "authStorage" | "getApiKeyForProvider" | "getProviderBaseUrl" | "getProviderHeaders">;
	sessionId: string;
	instructions: string;
	/** Voice for the backend; unset uses its default (the account's voice on Codex). */
	voice?: string;
	callbacks: LiveBackendCallbacks;
	/** Custom `live.endpoint` server replacing Codex for the WebRTC call; unused by WebSocket backends. */
	endpoint?: LiveEndpoint;
	/** Service (`live.provider`) of a direct WebRTC call without {@link endpoint}; unused by relays and WebSockets. */
	provider?: LiveProvider;
	createPlayback: LivePlaybackFactory;
	/** Caller-owned or remote viewer WebRTC offer; only the Codex backend accepts one. */
	sdpOffer?: string;
	/** Earlier conversation a Codex call starts with; WebSocket backends start fresh. */
	initialItems?: readonly LiveInitialItem[];
	/** Devices and microphone processing of the Codex call's native peer. */
	hostAudio?: LiveHostAudio;
	/** Aborts a Codex call that is still connecting. */
	signal?: AbortSignal;
}

/** Builds the `…/realtime?model=` socket URL under an HTTP(S) provider base URL. */
export function buildRealtimeSocketUrl(baseUrl: string, model: string): string {
	const url = new URL(baseUrl);
	if (url.protocol === "https:") url.protocol = "wss:";
	else if (url.protocol === "http:") url.protocol = "ws:";
	else if (url.protocol !== "wss:" && url.protocol !== "ws:") {
		throw new Error(`Live realtime base URL must be http(s) or ws(s): ${baseUrl}`);
	}
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/realtime`;
	url.search = "";
	url.searchParams.set("model", model);
	return url.toString();
}

/** The gateway URL, credential and headers a relayed Codex call (`<gateway>/…/openai-codex/live`) uses. */
async function resolveCodexRelay(
	id: string,
	relay: { provider: string; model: string },
	registry: CreateLiveBackendOptions["registry"],
	sessionId: string,
): Promise<LiveCodexRelay> {
	const { provider, model } = relay;
	const baseUrl = registry.getProviderBaseUrl(provider);
	if (!baseUrl) throw new Error(`Live model ${id}: provider "${provider}" has no base URL configured`);
	const apiKey = await registry.getApiKeyForProvider(provider, sessionId);
	if (apiKey === undefined) {
		throw new Error(`Live model ${id}: no credential for "${provider}"; run /login or configure its key`);
	}
	const headers: Record<string, string> = { ...(await registry.getProviderHeaders(provider)) };
	if (apiKey !== kNoAuth) headers.Authorization = `Bearer ${apiKey}`;
	return { baseUrl, model, headers, provider };
}

/**
 * Opens the live backend for a selection. Codex keeps its OAuth WebRTC call, signals the custom
 * `live.endpoint` instead, or (a gateway path ending in `openai-codex/live`) has the gateway relay it;
 * every other provider is an OpenAI-Realtime-compatible WebSocket authenticated with that provider's
 * omp credential: xAI providers on `api.x.ai`, anything else under the provider's
 * configured base URL (OpenAI defaults to api.openai.com, `opera-neon` to the local opera-shim).
 */
export async function createLiveBackend(options: CreateLiveBackendOptions): Promise<LiveBackend> {
	const { selection, registry } = options;
	if (selection.kind === "codex") {
		return new CodexLiveBackend({
			authStorage: registry.authStorage,
			endpoint: options.endpoint,
			provider: options.provider,
			relay:
				selection.relay && (await resolveCodexRelay(selection.id, selection.relay, registry, options.sessionId)),
			grokVoice: selection.id === STENCIL_VOICE_MODEL,
			sessionId: options.sessionId,
			instructions: options.instructions,
			voice: options.voice,
			initialItems: options.initialItems,
			hostAudio: options.hostAudio,
			callbacks: options.callbacks,
			sdpOffer: options.sdpOffer,
			signal: options.signal,
		});
	}
	if (options.sdpOffer !== undefined) {
		throw new Error(
			`Caller-owned WebRTC audio needs live.model openai-codex/live; ${selection.id} runs over a WebSocket`,
		);
	}
	const { provider } = selection;
	const xai = XAI_LIVE_PROVIDERS[provider] === true;
	const baseUrl = xai
		? XAI_REALTIME_BASE_URL
		: provider === OPERA_LIVE_PROVIDER
			? resolveOperaNeonBaseUrl(registry.getProviderBaseUrl(provider))
			: (registry.getProviderBaseUrl(provider) ?? (provider === "openai" ? OPENAI_REALTIME_BASE_URL : undefined));
	if (!baseUrl) {
		throw new Error(`Live model ${selection.id}: provider "${provider}" has no base URL configured`);
	}
	const url = buildRealtimeSocketUrl(baseUrl, selection.model);
	const apiKey = await registry.getApiKeyForProvider(provider, options.sessionId);
	if (apiKey === undefined) {
		throw new Error(`Live model ${selection.id}: no credential for "${provider}"; run /login or configure its key`);
	}
	const headers: Record<string, string> = xai ? {} : { ...(await registry.getProviderHeaders(provider)) };
	if (apiKey !== kNoAuth) headers.Authorization = `Bearer ${apiKey}`;
	return new RealtimeWsBackend({
		url,
		dialect: selection.dialect,
		headers,
		proxy: getProxyForUrl(provider, new URL(baseUrl)),
		instructions: options.instructions,
		voice: options.voice,
		callbacks: options.callbacks,
		createPlayback: options.createPlayback,
		label: xai ? "xAI realtime" : `${provider} realtime`,
	});
}
