const CODEX_LIVE_PROVIDER = "openai-codex";
const CODEX_LIVE_MODEL = "live";

/** `live.model` selector for the Codex Frameless Bidi WebRTC backend. */
export const DEFAULT_LIVE_MODEL = `${CODEX_LIVE_PROVIDER}/${CODEX_LIVE_MODEL}`;

/** Default Grok Voice realtime model. */
export const DEFAULT_XAI_REALTIME_MODEL = "grok-voice-latest";

/** Wire dialect spoken by an OpenAI-Realtime-compatible WebSocket backend. */
export type LiveRealtimeDialect = "xai" | "openai";

/** omp provider of the local opera-shim (the `opera-neon` API-key login); its realtime model is {@link OPERA_LIVE_MODEL}. */
export const OPERA_LIVE_PROVIDER = "opera-neon";

/** opera-shim model that runs `/v1/realtime` as the OpenAI Realtime protocol over Opera's voice call. */
export const OPERA_LIVE_MODEL = "opera-live";

/** Opera reports its own voice when the call starts; this placeholder is the only accepted `voice`. */
export const OPERA_LIVE_VOICE = "auto";

/** Voice roster a live backend accepts. */
export type LiveVoiceFamily = "codex" | LiveRealtimeDialect | "opera";

/** A parsed `live.model` value. */
export type LiveModelSelection =
	| {
			kind: "codex";
			id: string;
			/**
			 * Gateway relaying the call with its own Codex login (`bifrost/team-gateway/openai-codex/live`): the
			 * omp provider whose base URL and credential reach the gateway, and the model it routes.
			 */
			relay?: { provider: string; model: string };
	  }
	| {
			kind: "realtime";
			id: string;
			/** omp provider whose credential and base URL open the socket. */
			provider: string;
			/** Model sent as the `?model=` query parameter (gateways take `<provider>/<model>`). */
			model: string;
			dialect: LiveRealtimeDialect;
			/** Opera's voice call through the opera-shim, which picks its own voice ({@link OPERA_LIVE_VOICE}). */
			opera: boolean;
	  };

/** Providers whose realtime socket is `wss://api.x.ai/v1/realtime`, authenticated by their omp credential. */
export const XAI_LIVE_PROVIDERS: Readonly<Record<string, true>> = {
	xai: true,
	"xai-oauth": true,
	"xai-grok-build": true,
};

/**
 * Parses `provider/model` into a live backend selection: `openai-codex/*` is the Codex WebRTC call, as
 * is a gateway path ending in `openai-codex/live` (relayed with the gateway's Codex login); anything
 * else an OpenAI-Realtime-compatible WebSocket. xAI providers and gateway models routed to
 * `xai/*` speak the xAI dialect (top-level `voice`/`turn_detection`); the rest the OpenAI GA dialect.
 * `opera-neon/opera-live` (or a gateway's `<provider>/opera-live`) is Opera's voice call.
 */
export function parseLiveModel(value: string, source = "live.model"): LiveModelSelection {
	const id = value.trim() || DEFAULT_LIVE_MODEL;
	const slash = id.indexOf("/");
	if (slash <= 0 || slash === id.length - 1) {
		throw new Error(`Invalid ${source} "${id}": expected <provider>/<model>, e.g. ${DEFAULT_LIVE_MODEL}`);
	}
	const provider = id.slice(0, slash);
	const model = id.slice(slash + 1);
	if (provider === CODEX_LIVE_PROVIDER) return { kind: "codex", id };
	// A gateway path ending in the Codex live model relays the Codex WebRTC call, not a WebSocket.
	if (model === DEFAULT_LIVE_MODEL || model.endsWith(`/${DEFAULT_LIVE_MODEL}`)) {
		return { kind: "codex", id, relay: { provider, model } };
	}
	// xAI's dialect when the resolved provider or any gateway-nested inner provider is xAI: a path
	// like `bifrost/team-gateway/xai-grok-build/grok-voice-latest` carries the xAI inner provider deeper
	// than the first segment, while the legacy bifrost shorthand `…/xai/<model>` names one directly.
	const xai =
		XAI_LIVE_PROVIDERS[provider] === true || id.split("/").some(segment => XAI_LIVE_PROVIDERS[segment] === true);
	const opera =
		provider === OPERA_LIVE_PROVIDER || model === OPERA_LIVE_MODEL || model.endsWith(`/${OPERA_LIVE_MODEL}`);
	return { kind: "realtime", id, provider, model, dialect: xai ? "xai" : "openai", opera };
}

/** Voice roster used by a selection. */
export function liveVoiceFamily(selection: LiveModelSelection): LiveVoiceFamily {
	if (selection.kind === "codex") return "codex";
	return selection.opera ? "opera" : selection.dialect;
}
