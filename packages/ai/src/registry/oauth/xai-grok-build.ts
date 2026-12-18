/**
 * xAI Grok Build browser OAuth (authorization-code + PKCE).
 *
 * Fork-only provider: upstream closed the Grok Build PR unmerged. Login and
 * refresh stay custom hooks behind `auth/xai-grok-build.kdl`.
 */

import * as AIError from "../../error";
import type { FetchImpl } from "../../types";
import { wrapFetchForProxy } from "../../utils/proxy";
import { OAuthCallbackFlow } from "./callback-server";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";
import { extractXAIAccessTokenSubject, fetchXAIOAuthIdentity, validateXAIEndpoint } from "./xai-oauth";

const XAI_OAUTH_ISSUER = "https://auth.x.ai";
const XAI_OAUTH_DISCOVERY_URL = `${XAI_OAUTH_ISSUER}/.well-known/openid-configuration`;
function grokClientId(): string {
	const id = process.env.PI_AI_GROK_BUILD_CLIENT_ID?.trim();
	if (!id) throw new Error("Set PI_AI_GROK_BUILD_CLIENT_ID to your authorized OAuth client ID.");
	return id;
}
const XAI_OAUTH_SCOPE = "openid profile email offline_access grok-cli:access api:access";
const XAI_GROK_BUILD_SCOPE = `${XAI_OAUTH_SCOPE} conversations:read conversations:write`;
const XAI_GROK_BUILD_REFERRER = "grok-build";
const XAI_GROK_BUILD_PROVIDER = "xai-grok-build";
export const XAI_GROK_BUILD_CALLBACK_PORT = 8086;

const ACCESS_TOKEN_CLIENT_SKEW_MS = 5 * 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 15_000;
const TOKEN_REQUEST_TIMEOUT_MS = 20_000;

interface XAIOAuthDiscovery {
	authorization_endpoint: string;
	token_endpoint: string;
	userinfo_endpoint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

function isAllowlistedOAuthErrorCode(value: unknown): value is string {
	return (
		value === "invalid_request" ||
		value === "invalid_client" ||
		value === "invalid_grant" ||
		value === "unauthorized_client" ||
		value === "unsupported_grant_type" ||
		value === "invalid_scope"
	);
}

async function discoverGrokBuildEndpoints(fetchImpl: FetchImpl, signal?: AbortSignal): Promise<XAIOAuthDiscovery> {
	let response: Response;
	try {
		response = await fetchImpl(XAI_OAUTH_DISCOVERY_URL, {
			method: "GET",
			headers: { Accept: "application/json" },
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(DISCOVERY_TIMEOUT_MS)])
				: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
		});
	} catch (error) {
		throw new AIError.OAuthError(
			`xAI OIDC discovery failed: ${error instanceof Error ? error.message : String(error)}`,
			{ kind: "discovery", provider: XAI_GROK_BUILD_PROVIDER, cause: error },
		);
	}
	if (response.status !== 200) {
		throw new AIError.OAuthError(`xAI OIDC discovery returned status ${response.status}.`, {
			kind: "discovery",
			provider: XAI_GROK_BUILD_PROVIDER,
			status: response.status,
		});
	}
	let payload: unknown;
	try {
		payload = await response.json();
	} catch (error) {
		throw new AIError.OAuthError(
			`xAI OIDC discovery returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ kind: "validation", provider: XAI_GROK_BUILD_PROVIDER, cause: error },
		);
	}
	if (!isRecord(payload)) {
		throw new AIError.OAuthError("xAI OIDC discovery response was not a JSON object.", {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}
	const endpoints = {
		authorization_endpoint:
			typeof payload.authorization_endpoint === "string" ? payload.authorization_endpoint.trim() : "",
		token_endpoint: typeof payload.token_endpoint === "string" ? payload.token_endpoint.trim() : "",
		userinfo_endpoint: typeof payload.userinfo_endpoint === "string" ? payload.userinfo_endpoint.trim() : "",
	};
	for (const [field, endpoint] of Object.entries(endpoints)) {
		if (!endpoint) {
			throw new AIError.OAuthError(`xAI OIDC discovery response was missing ${field}.`, {
				kind: "validation",
				provider: XAI_GROK_BUILD_PROVIDER,
			});
		}
		validateXAIEndpoint(endpoint, field);
	}
	return endpoints;
}

function parseXAITokenResponse(payload: unknown, label: string, refreshTokenFallback?: string): OAuthCredentials {
	if (!isRecord(payload)) {
		throw new AIError.OAuthError(`${label} was not a JSON object`, {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}
	const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
	const responseRefreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : "";
	const refreshToken = responseRefreshToken || refreshTokenFallback || "";
	const expiresInSeconds = payload.expires_in;
	if (!accessToken) {
		throw new AIError.OAuthError(`${label} missing access_token`, {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}
	if (!refreshToken) {
		throw new AIError.OAuthError(`${label} missing refresh_token`, {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}
	if (typeof expiresInSeconds !== "number" || !Number.isFinite(expiresInSeconds)) {
		throw new AIError.OAuthError(`${label} missing expires_in`, {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}
	return {
		access: accessToken,
		refresh: refreshToken,
		expires: Date.now() + expiresInSeconds * 1000 - ACCESS_TOKEN_CLIENT_SKEW_MS,
	};
}

async function withXAIOAuthIdentity(
	credentials: OAuthCredentials,
	fetchOverride?: FetchImpl,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const identity = await fetchXAIOAuthIdentity(credentials.access, fetchOverride, signal);
	const accountId = identity?.accountId ?? credentials.accountId ?? extractXAIAccessTokenSubject(credentials.access);
	const email = identity?.email ?? credentials.email;
	return {
		...credentials,
		...(accountId ? { accountId } : {}),
		...(email ? { email } : {}),
	};
}

class XAIGrokBuildOAuthFlow extends OAuthCallbackFlow {
	#discovery: XAIOAuthDiscovery;
	#verifier: string;
	#challenge: string;
	#fetch: FetchImpl;

	constructor(
		ctrl: OAuthController,
		discovery: XAIOAuthDiscovery,
		pkce: { verifier: string; challenge: string },
		fetchImpl: FetchImpl,
		callbackPort: number,
	) {
		super(ctrl, {
			preferredPort: callbackPort,
			callbackHostname: "127.0.0.1",
			callbackPath: "/callback",
		});
		this.#discovery = discovery;
		this.#verifier = pkce.verifier;
		this.#challenge = pkce.challenge;
		this.#fetch = fetchImpl;
	}

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string }> {
		const params = new URLSearchParams({
			response_type: "code",
			client_id: grokClientId(),
			redirect_uri: redirectUri,
			scope: XAI_GROK_BUILD_SCOPE,
			code_challenge: this.#challenge,
			code_challenge_method: "S256",
			state,
			nonce: crypto.randomUUID(),
			referrer: XAI_GROK_BUILD_REFERRER,
		});
		return { url: `${this.#discovery.authorization_endpoint}?${params.toString()}` };
	}

	override generateState(): string {
		return crypto.randomUUID();
	}

	async exchangeToken(code: string, _state: string, redirectUri: string): Promise<OAuthCredentials> {
		let response: Response;
		try {
			response = await this.#fetch(this.#discovery.token_endpoint, {
				method: "POST",
				headers: {
					"Content-Type": "application/x-www-form-urlencoded",
					Accept: "application/json",
				},
				body: new URLSearchParams({
					grant_type: "authorization_code",
					client_id: grokClientId(),
					code,
					code_verifier: this.#verifier,
					redirect_uri: redirectUri,
				}),
				signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new AIError.OAuthError(
				`xAI authorization-code exchange failed: ${error instanceof Error ? error.message : String(error)}`,
				{ kind: "token-exchange", provider: XAI_GROK_BUILD_PROVIDER, cause: error },
			);
		}
		if (!response.ok) {
			throw new AIError.OAuthError(`xAI authorization-code exchange failed: ${response.status}`, {
				kind: "token-exchange",
				provider: XAI_GROK_BUILD_PROVIDER,
				status: response.status,
			});
		}
		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			throw new AIError.OAuthError("xAI authorization-code exchange returned invalid JSON", {
				kind: "validation",
				provider: XAI_GROK_BUILD_PROVIDER,
				cause: error,
			});
		}
		const credentials = parseXAITokenResponse(payload, "xAI authorization-code token response");
		return this.#attachUserInfo(credentials);
	}

	async #attachUserInfo(credentials: OAuthCredentials): Promise<OAuthCredentials> {
		let response: Response;
		try {
			response = await this.#fetch(this.#discovery.userinfo_endpoint, {
				headers: { Authorization: `Bearer ${credentials.access}`, Accept: "application/json" },
				signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			throw new AIError.OAuthError(
				`xAI userinfo request failed: ${error instanceof Error ? error.message : String(error)}`,
				{ kind: "http", provider: XAI_GROK_BUILD_PROVIDER, cause: error },
			);
		}
		if (!response.ok) {
			throw new AIError.OAuthError(`xAI userinfo request failed: ${response.status}`, {
				kind: "http",
				provider: XAI_GROK_BUILD_PROVIDER,
				status: response.status,
			});
		}
		let payload: unknown;
		try {
			payload = await response.json();
		} catch (error) {
			throw new AIError.OAuthError("xAI userinfo response returned invalid JSON", {
				kind: "validation",
				provider: XAI_GROK_BUILD_PROVIDER,
				cause: error,
			});
		}
		if (!isRecord(payload) || typeof payload.sub !== "string" || !payload.sub.trim()) {
			throw new AIError.OAuthError("xAI userinfo response missing sub", {
				kind: "validation",
				provider: XAI_GROK_BUILD_PROVIDER,
			});
		}
		const email = typeof payload.email === "string" && payload.email.trim() ? payload.email : undefined;
		return { ...credentials, accountId: payload.sub, ...(email ? { email } : {}) };
	}
}

export async function loginXAIGrokBuild(
	ctrl: OAuthController,
	callbackPort: number = XAI_GROK_BUILD_CALLBACK_PORT,
): Promise<OAuthCredentials> {
	const fetchImpl = wrapFetchForProxy(ctrl.fetch ?? fetch, "xai");
	const discovery = await discoverGrokBuildEndpoints(fetchImpl, ctrl.signal);
	const pkce = await generatePKCE();
	try {
		return await new XAIGrokBuildOAuthFlow(ctrl, discovery, pkce, fetchImpl, callbackPort).login();
	} catch (error) {
		if (error instanceof AIError.OAuthError || error instanceof AIError.LoginCancelledError) throw error;
		throw new AIError.OAuthError(error instanceof Error ? error.message : String(error), {
			kind: error instanceof AIError.ConfigurationError ? "configuration" : "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
			cause: error,
		});
	}
}

export async function refreshXAIGrokBuildToken(
	refreshToken: string,
	fetchOverride?: FetchImpl,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	const fetchImpl = wrapFetchForProxy(fetchOverride ?? fetch, "xai");
	if (typeof refreshToken !== "string" || !refreshToken.trim()) {
		throw new AIError.OAuthError("missing refresh_token", {
			kind: "validation",
			provider: XAI_GROK_BUILD_PROVIDER,
		});
	}

	const discovery = await discoverGrokBuildEndpoints(fetchImpl, signal);
	const tokenEndpoint = validateXAIEndpoint(discovery.token_endpoint, "token_endpoint");

	const body = new URLSearchParams({
		grant_type: "refresh_token",
		client_id: grokClientId(),
		refresh_token: refreshToken,
	});

	let response: Response;
	try {
		response = await fetchImpl(tokenEndpoint, {
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
				Accept: "application/json",
			},
			body,
			redirect: "error",
			signal: signal
				? AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS)])
				: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		if (error instanceof AIError.OAuthError) throw error;
		throw new AIError.OAuthError(
			`xAI token refresh failed: ${error instanceof Error ? error.message : String(error)}`,
			{
				kind: "token-refresh",
				provider: XAI_GROK_BUILD_PROVIDER,
				cause: error,
			},
		);
	}

	if (!response.ok) {
		let errorCode: string | undefined;
		try {
			const payload: unknown = await response.json();
			if (isRecord(payload) && isAllowlistedOAuthErrorCode(payload.error)) {
				errorCode = payload.error;
			}
		} catch {
			// Build diagnostics never include untrusted response text.
		}
		throw new AIError.OAuthError(`xAI token refresh failed: ${response.status}${errorCode ? ` ${errorCode}` : ""}`, {
			kind: "token-refresh",
			provider: XAI_GROK_BUILD_PROVIDER,
			status: response.status,
		});
	}

	let payload: unknown;
	try {
		payload = await response.json();
	} catch (error) {
		throw new AIError.OAuthError(
			`xAI token refresh returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
			{ kind: "validation", provider: XAI_GROK_BUILD_PROVIDER, cause: error },
		);
	}
	const credentials = parseXAITokenResponse(payload, "xAI token refresh response", refreshToken);
	return withXAIOAuthIdentity(credentials, fetchImpl, signal);
}

/** Custom-login hook for `auth/xai-grok-build.kdl`. */
export async function loginXAIGrokBuildHook(ctrl: OAuthController): Promise<OAuthCredentials> {
	return loginXAIGrokBuild(ctrl, XAI_GROK_BUILD_CALLBACK_PORT);
}

/** Custom-refresh hook for `auth/xai-grok-build.kdl`. */
export async function refreshXAIGrokBuildHook(
	credentials: OAuthCredentials,
	signal?: AbortSignal,
): Promise<OAuthCredentials> {
	return refreshXAIGrokBuildToken(credentials.refresh, undefined, signal);
}
