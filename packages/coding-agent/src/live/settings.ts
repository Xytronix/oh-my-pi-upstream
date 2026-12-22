/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { MAX_THINKING_SUFFIX_OPTIONS, splitThinkingSuffix } from "../config/model-selector";
import { register, type ScopeLike } from "../config/registry";
import {
	DEFAULT_LIVE_MODEL,
	type LiveModelSelection,
	type LiveVoiceFamily,
	liveVoiceFamily,
	OPERA_LIVE_VOICE,
	parseLiveModel,
} from "./models";
import { STENCIL_LIVE_MODEL } from "./public-protocol";
import type { HostDeviceChoice } from "./routes";
import { STENCIL_VOICE_MODEL } from "./voice-protocol";
import {
	DEFAULT_OPENAI_LIVE_VOICE,
	DEFAULT_XAI_LIVE_VOICE,
	LIVE_VOICE_OPTIONS,
	OPENAI_LIVE_VOICE_OPTIONS,
	OPENAI_LIVE_VOICE_VALUES,
	XAI_LIVE_VOICE_OPTIONS,
	XAI_LIVE_VOICE_VALUES,
} from "./voices";

/** Stencil Cloud's choices; `live.model` also accepts other providers' selectors. */
export const LIVE_MODEL_CHOICES = [STENCIL_LIVE_MODEL, STENCIL_VOICE_MODEL] as const;

export const cfgLiveModel = register({
	id: "live.model",
	type: "string",
	default: DEFAULT_LIVE_MODEL,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Model",
		description:
			"Realtime voice model for /live when the live role in /models is unassigned (the role takes precedence): openai-codex/live (GPT-Live on Codex or Stencil Cloud, per live.provider), xai/grok-voice-3.0 (Grok Voice; on Stencil Cloud when live.provider picks it, on this machine's microphone and speaker only), xai-grok-build/grok-voice-latest, openai/gpt-realtime, opera-neon/opera-live (Opera voice through the local opera-shim), or a gateway provider/model such as bifrost/xai/grok-voice-latest",
	},
});

/** Values of `live.provider`: which service runs live calls when `live.endpoint` is unset. */
export const LIVE_PROVIDER_CHOICES = ["auto", "codex", "stencil"] as const;
export type LiveProviderChoice = (typeof LIVE_PROVIDER_CHOICES)[number];

export const cfgLiveProvider = register({
	id: "live.provider",
	type: "enum",
	values: LIVE_PROVIDER_CHOICES,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Provider",
		description: "Service that runs live voice calls; live.endpoint overrides it",
		options: [
			{
				value: "auto",
				label: "Auto",
				description: "Codex with an OpenAI Codex login, else Stencil Cloud with a Stencil account",
			},
			{ value: "codex", label: "Codex", description: "GPT-Live through your OpenAI Codex (ChatGPT) login" },
			{
				value: "stencil",
				label: "Stencil Cloud",
				description: "GPT-Live through Stencil Cloud, billed to your omp pass",
			},
		],
	},
});

export const cfgLiveVoice = register({
	id: "live.voice",
	type: "string",
	default: "",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Voice",
		description:
			"Voice of realtime voice sessions, by id or name; empty uses the voice selected in your ChatGPT account (Stencil Cloud: marin). Stencil Cloud and a custom live endpoint take other names (set in config)",
		options: LIVE_VOICE_OPTIONS,
	},
});

export const cfgLiveXaiVoice = register({
	id: "live.xaiVoice",
	type: "enum",
	values: XAI_LIVE_VOICE_VALUES,
	default: DEFAULT_XAI_LIVE_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Grok Voice",
		description: "Voice used by Grok Voice live sessions (Stencil Cloud, xAI providers and gateway xai/* models)",
		options: XAI_LIVE_VOICE_OPTIONS,
	},
});

export const cfgLiveOpenAIVoice = register({
	id: "live.openaiVoice",
	type: "enum",
	values: OPENAI_LIVE_VOICE_VALUES,
	default: DEFAULT_OPENAI_LIVE_VOICE,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Realtime Voice",
		description: "Voice used by OpenAI Realtime live sessions (API key or gateway)",
		options: OPENAI_LIVE_VOICE_OPTIONS,
	},
});

export const cfgLiveInputDevice = register({
	id: "live.inputDevice",
	type: "string",
	default: undefined,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Microphone",
		description: "Microphone of live voice sessions on this machine, by device id; empty uses the system default",
		options: "runtime",
	},
});

export const cfgLiveOutputDevice = register({
	id: "live.outputDevice",
	type: "string",
	default: undefined,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Speaker",
		description: "Speaker of live voice sessions on this machine, by device id; empty uses the system default",
		options: "runtime",
	},
});

export const cfgLiveEchoCancellation = register({
	id: "live.echoCancellation",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Echo Cancellation",
		description: "Remove the call's own voice from this machine's microphone, so speakers work without headphones",
	},
});

export const cfgLiveNoiseSuppression = register({
	id: "live.noiseSuppression",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Noise Suppression",
		description: "Suppress steady background noise in this machine's microphone during live calls",
	},
});

export const cfgLiveAutoGain = register({
	id: "live.autoGain",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Auto Gain",
		description: "Level this machine's microphone volume automatically during live calls",
	},
});

function validateLiveEndpoint(raw: unknown): void {
	if (typeof raw !== "string" || !raw.trim()) return;
	let protocol: string;
	try {
		protocol = new URL(raw.trim()).protocol;
	} catch {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
	if (protocol !== "http:" && protocol !== "https:") {
		throw new Error(`live.endpoint must be an http(s) URL, got ${JSON.stringify(raw)}`);
	}
}

export const cfgLiveEndpoint = register({
	id: "live.endpoint",
	type: "string",
	default: undefined,
	validate: validateLiveEndpoint,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint",
		description:
			"Base URL of an OpenAI Realtime WebRTC-compatible server (e.g. http://127.0.0.1:8080/v1) used for live voice instead of Codex or Stencil Cloud; empty uses live.provider",
	},
});

export const cfgLiveApiKey = register({
	id: "live.apiKey",
	type: "string",
	default: undefined,
	credential: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Endpoint API Key",
		description: "Bearer key sent only to the live endpoint: a literal, an environment variable name, or !command",
	},
});

export const cfgLiveSleepPrevention = register({
	id: "live.sleepPrevention",
	type: "enum",
	values: ["off", "idle", "display"] as const,
	default: "off",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Sleep Prevention",
		description:
			"Keep the machine awake for the whole connected live call, including while listening and between turns; manual locking still works",
		options: [
			{ value: "off", label: "Off", description: "Hold nothing beyond power.sleepPrevention during agent turns" },
			{ value: "idle", label: "Prevent Idle Sleep", description: "Keep the system awake (macOS `caffeinate -i`)" },
			{
				value: "display",
				label: "Prevent Display Sleep",
				description: "Also keep the display from idle-sleeping (macOS `caffeinate -i -d`)",
			},
		],
	},
});

export const cfgLiveIdleStopMinutes = register({
	id: "live.idleStopMinutes",
	type: "number",
	default: 10,
	validate: raw => {
		if (typeof raw === "number" && raw < 0) {
			throw new Error(`Invalid live.idleStopMinutes: expected 0 or more minutes, got ${raw}.`);
		}
	},
	ui: {
		tab: "providers",
		group: "Services",
		label: "Live Idle Stop",
		description:
			"End a live call whose audio runs on this machine or a Tern viewer after this many minutes without speech or agent work (a muted call still bills by the minute); 0 keeps calls open until you end them",
		options: [
			{ value: "0", label: "Never" },
			{ value: "2", label: "2 minutes" },
			{ value: "5", label: "5 minutes" },
			{ value: "10", label: "10 minutes" },
			{ value: "15", label: "15 minutes" },
			{ value: "30", label: "30 minutes" },
			{ value: "60", label: "1 hour" },
		],
	},
});

/** Voices of the backends that publish a fixed list; Codex checks against the account's own list at start. */
const LIVE_VOICES: Record<Exclude<LiveVoiceFamily, "codex">, readonly string[]> = {
	xai: XAI_LIVE_VOICE_VALUES,
	openai: OPENAI_LIVE_VOICE_VALUES,
	opera: [OPERA_LIVE_VOICE],
};

/** The realtime model and voice one live session uses. */
export interface LiveTarget {
	/** `<provider>/<model>` selector, e.g. `openai-codex/live`. */
	model: string;
	/** Voice to ask for; unset on a Codex call uses the voice selected in the ChatGPT account. */
	voice: string | undefined;
}

/**
 * The live backend selection: the `live` model role (any `:effort` suffix dropped; realtime
 * sessions take none), else `live.model`, else {@link DEFAULT_LIVE_MODEL}. An invalid role value
 * throws like an invalid `live.model`.
 */
export function resolveLiveSelection(scope: ScopeLike): LiveModelSelection {
	const settings = "settings" in scope ? scope.settings : scope;
	const role = settings.getModelRole("live")?.trim();
	if (role) return parseLiveModel(splitThinkingSuffix(role, -1, MAX_THINKING_SUFFIX_OPTIONS).base, "live role");
	return parseLiveModel(cfgLiveModel.get(scope) ?? DEFAULT_LIVE_MODEL);
}

/** The voice the settings name for a backend's roster (`live.voice`, `live.xaiVoice`, `live.openaiVoice`). */
export function configuredLiveVoice(scope: ScopeLike, family: LiveVoiceFamily): string | undefined {
	switch (family) {
		case "codex":
			return cfgLiveVoice.get(scope).trim() || undefined;
		case "xai":
			return cfgLiveXaiVoice.get(scope) || DEFAULT_XAI_LIVE_VOICE;
		case "opera":
			return OPERA_LIVE_VOICE;
		case "openai":
			return cfgLiveOpenAIVoice.get(scope) || DEFAULT_OPENAI_LIVE_VOICE;
	}
}

/**
 * Resolves the live model (the `live` role, else `live.model`) and the voice for its backend: an
 * explicit choice (validated against that backend's voices), else the backend's voice setting
 * (`live.voice`, `live.xaiVoice`, `live.openaiVoice`). A Codex voice (an id or display name) is
 * matched against the account's voice list when the call starts, and a custom `live.endpoint`
 * replacing Codex names its own voices, so neither is checked here; an unset `live.voice` leaves
 * the Codex call on the account's voice.
 */
export function resolveLiveTarget(scope: ScopeLike, voice?: string): LiveTarget {
	const selection = resolveLiveSelection(scope);
	const family = liveVoiceFamily(selection);
	const explicit = voice?.trim();
	if (explicit) {
		if (family !== "codex" && !LIVE_VOICES[family].includes(explicit)) {
			throw new Error(
				`Voice "${explicit}" is not available for live model ${selection.id}; choose one of ${LIVE_VOICES[family].join(", ")}`,
			);
		}
		return { model: selection.id, voice: explicit };
	}
	return { model: selection.id, voice: configuredLiveVoice(scope, family) };
}

/** The host devices the live settings name; unset fields are the system defaults. */
export function liveHostDeviceChoice(scope: ScopeLike): HostDeviceChoice {
	const inputDevice = cfgLiveInputDevice.get(scope)?.trim();
	const outputDevice = cfgLiveOutputDevice.get(scope)?.trim();
	return { ...(inputDevice ? { inputDevice } : {}), ...(outputDevice ? { outputDevice } : {}) };
}

/** Microphone processing of host-route live calls (`live.echoCancellation`, `live.noiseSuppression`, `live.autoGain`). */
export interface LiveAudioProcessing {
	readonly echoCancellation: boolean;
	readonly noiseSuppression: boolean;
	readonly autoGain: boolean;
}

export function liveAudioProcessing(scope: ScopeLike): LiveAudioProcessing {
	return {
		echoCancellation: cfgLiveEchoCancellation.get(scope),
		noiseSuppression: cfgLiveNoiseSuppression.get(scope),
		autoGain: cfgLiveAutoGain.get(scope),
	};
}
