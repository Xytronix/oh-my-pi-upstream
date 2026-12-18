/**
 * Shared OAuth flow for Google-style providers (Gemini CLI, Antigravity).
 *
 * Both providers use the same authorization-code flow shape; only the client
 * credentials, scopes, endpoint constants, and project-discovery logic differ.
 */
import { antigravityFetch } from "@oh-my-pi/pi-catalog/wire/antigravity-http";
import * as AIError from "../../error";
import type { FetchImpl } from "../../types";

/**
 * Per-request timeout for the post-callback provisioning phase (token exchange,
 * user-info, project discovery/onboarding, LRO polling). These Cloud Code
 * Assist calls normally settle in well under this window; a longer stall means
 * a hung endpoint that must surface a login error instead of hanging forever.
 * The callback server's own 300s deadline covers only the browser-callback wait
 * ({@link OAuthCallbackFlow}) and does not gate this phase.
 */
export const OAUTH_REQUEST_TIMEOUT_MS = 30_000;

/** Options for {@link oauthFetch}. */
export interface OAuthFetchOptions {
	/** Provider id recorded on any {@link AIError.OAuthError} raised. */
	provider: string;
	/** Controller signal; when it aborts, the in-flight request is cancelled. */
	signal?: AbortSignal;
	/** Override the per-request timeout (defaults to {@link OAUTH_REQUEST_TIMEOUT_MS}). */
	timeoutMs?: number;
}

/**
 * Throw {@link AIError.LoginCancelledError} when the controller signal has
 * already aborted. Gates each provisioning round-trip, which the callback-wait
 * cancellation checks in {@link OAuthCallbackFlow} do not reach.
 */
export function throwIfLoginCancelled(signal: AbortSignal | undefined): void {
	if (signal?.aborted) {
		throw new AIError.LoginCancelledError(`OAuth login cancelled: ${String(signal.reason)}`);
	}
}

/**
 * Provisioning requests compose the controller signal with a
 * per-request timeout so a stalled endpoint aborts instead of hanging login,
 * and user cancellation aborts the in-flight request. Cancellation surfaces as
 * {@link AIError.LoginCancelledError}; a timeout surfaces as an
 * {@link AIError.OAuthError} with `kind: "timeout"`.
 */
export async function oauthFetch(
	url: string,
	init: RequestInit,
	{ provider, signal, timeoutMs = OAUTH_REQUEST_TIMEOUT_MS }: OAuthFetchOptions,
): Promise<Response> {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
	try {
		return await antigravityFetch(url, { ...init, signal: requestSignal });
	} catch (err) {
		if (signal?.aborted) {
			throw new AIError.LoginCancelledError(`OAuth login cancelled: ${String(signal.reason)}`);
		}
		if (timeoutSignal.aborted) {
			throw new AIError.OAuthError(`Timed out after ${timeoutMs}ms waiting for ${url}`, {
				kind: "timeout",
				provider,
			});
		}
		throw err;
	}
}

/** Go `url.QueryEscape`: only `A-Za-z0-9-_.~` stay literal and a space becomes `+`. */
function goQueryEscape(value: string): string {
	return encodeURIComponent(value)
		.replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
		.replace(/%20/g, "+");
}

/** Go `url.Values.Encode` of a form body: keys sorted, each pair query-escaped. */
function goFormEncode(body: string): string {
	const params = new URLSearchParams(body);
	params.sort();
	return Array.from(params, ([key, value]) => `${goQueryEscape(key)}=${goQueryEscape(value)}`).join("&");
}

/**
 * Limit OAuth request headers to Authorization and Content-Type, and sort form keys.
 */
export const antigravityOAuthFetch: FetchImpl = (input, init) => {
	const callerHeaders = new Headers(init?.headers);
	const headers: Record<string, string> = {};
	const authorization = callerHeaders.get("authorization");
	const contentType = callerHeaders.get("content-type");
	if (authorization !== null) headers.Authorization = authorization;
	if (contentType !== null) headers["Content-Type"] = contentType;
	let body = init?.body == null ? undefined : String(init.body);
	if (body !== undefined && contentType === "application/x-www-form-urlencoded") body = goFormEncode(body);
	return antigravityFetch(input, { method: init?.method ?? "GET", headers, body, signal: init?.signal });
};
