/**
 * Codex realtime voice (`/live`) wire: WebRTC signaling on chatgpt.com, the Frameless Bidi sideband
 * WebSocket on api.openai.com, and the session headers both carry. Shared by omp's direct call and
 * the auth gateway's relay, which signals Codex with its own `openai-codex` login.
 */
import { CODEX_BASE_URL, getCodexAccountId, getCodexClientVersion, OPENAI_HEADERS } from "./codex";

/** Signaling endpoint: `POST` `{ sdp, session }` JSON, answers 201 with the SDP answer and `Location`. */
export const CODEX_LIVE_SIGNALING_URL = `${CODEX_BASE_URL}/codex/realtime/calls?intent=quicksilver&architecture=avas`;

const CODEX_LIVE_ORIGINATOR = "Codex Desktop";
const CODEX_LIVE_CALL_ID_PATTERN = /^rtc_[\w-]+$/;

/** Whether `value` is a server-assigned Codex call ID (`rtc_*`). */
export function isCodexLiveCallId(value: string): boolean {
	return CODEX_LIVE_CALL_ID_PATTERN.test(value);
}

/** Extracts the server-assigned `rtc_*` call ID from a signaling Location header. */
export function parseCodexLiveCallId(location: string | null): string | undefined {
	if (!location) return undefined;
	return location.split("?", 1)[0]?.split("/").find(isCodexLiveCallId);
}

/** Builds the Frameless Bidi sideband WebSocket URL for an accepted Codex call. */
export function buildCodexLiveSidebandUrl(callId: string): string {
	return `wss://api.openai.com/v1/live/${encodeURIComponent(callId)}`;
}

/** Identity of one live call, sent on its signaling request and its sideband. */
export interface CodexLiveHeaderOptions {
	/** ChatGPT (Codex) OAuth access token. */
	accessToken: string;
	/** ChatGPT account; derived from the token when omitted. */
	accountId?: string;
	/** Conversation the call belongs to (`session-id` / `thread-id`). */
	sessionId: string;
	/** Per-call realtime session (`x-session-id`). */
	realtimeSessionId: string;
	/** Per-call voice session (`voice-session-id`), when the caller assigns one. */
	voiceSessionId?: string;
	/** DeviceCheck attestation envelope, when the platform produces one. */
	attestation?: string;
}

/** Headers of a Codex live signaling request and its sideband. */
export function codexLiveHeaders(options: CodexLiveHeaderOptions): Record<string, string> {
	const headers: Record<string, string> = {
		Authorization: `Bearer ${options.accessToken}`,
		"OpenAI-Alpha": "quicksilver=v2",
		"User-Agent": `${CODEX_LIVE_ORIGINATOR}/${getCodexClientVersion()}`,
		"x-session-id": options.realtimeSessionId,
		...(options.voiceSessionId ? { "voice-session-id": options.voiceSessionId } : {}),
		[OPENAI_HEADERS.ORIGINATOR]: CODEX_LIVE_ORIGINATOR,
		[OPENAI_HEADERS.VERSION]: getCodexClientVersion(),
		[OPENAI_HEADERS.SESSION_ID]: options.sessionId,
		[OPENAI_HEADERS.THREAD_ID]: options.sessionId,
	};
	const accountId = options.accountId ?? getCodexAccountId(options.accessToken);
	if (accountId) headers[OPENAI_HEADERS.ACCOUNT_ID] = accountId;
	if (options.attestation) headers[OPENAI_HEADERS.ATTESTATION] = options.attestation;
	return headers;
}
