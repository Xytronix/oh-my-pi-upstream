// Qoder device-authorization (PKCE S256) login + token refresh.
//
// Reverse-engineered from qodercli 1.0.48: the CLI opens
// `<web>/device/selectAccounts?challenge&challenge_method=S256&nonce&machine_id&client_id`,
// then polls `<openapi>/api/v1/deviceToken/poll` (HTTP 404 = pending) until it
// returns `{ token, refreshToken, expireTimeS, ... }`. That `token` is the
// Bearer used against the OpenAI-compatible model server
// (`https://api2-v2.qoder.sh/model/v1`). Refresh posts the stored refresh token
// to `<openapi>/api/v1/deviceToken/refresh` → `{ device_token, refresh_token, expires_at }`.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as AIError from "../../error";
import type { FetchImpl } from "../../types";
import { pollOAuthDeviceCodeFlow } from "./device-code";
import type { OAuthController, OAuthCredentials } from "./types";

const QODER_WEB_BASE_URL = "https://qoder.ai";
const QODER_OPENAPI_BASE_URL = "https://openapi.qoder.sh";

// Mirror the 5-min client skew used by anthropic.ts / xai-oauth.ts so every
// provider shares the same conservative expiry window.
const ACCESS_TOKEN_CLIENT_SKEW_MS = 5 * 60 * 1000;
const DEVICE_FLOW_EXPIRY_SECONDS = 300;
const DEVICE_FLOW_POLL_INTERVAL_SECONDS = 1;

interface QoderDeviceTokenResponse {
	token: string;
	refresh_token?: string;
	expires_at?: string;
	expires_in?: number;
}

interface QoderRefreshResponse {
	device_token?: string;
	refresh_token?: string;
	expires_at?: string;
}

/** Read a stable per-machine id; it only associates the browser approval with this host. */
function readMachineId(): string {
	for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			const id = readFileSync(path, "utf8").trim();
			if (id) return id;
		} catch {
			// try the next candidate
		}
	}
	return randomUUID();
}

/** Convert a Qoder expiry (unix seconds or ms) to a skew-adjusted ms epoch. */
function toExpiryMs(value: number | undefined, fallbackMs: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallbackMs;
	const ms = value < 1e12 ? value * 1000 : value;
	return ms - ACCESS_TOKEN_CLIENT_SKEW_MS;
}

/** Log in to Qoder with its PKCE device-authorization flow. */
export async function loginQoder(ctrl: OAuthController): Promise<OAuthCredentials> {
	const clientId = process.env.PI_AI_QODER_CLIENT_ID?.trim();
	if (!clientId) throw new Error("Set PI_AI_QODER_CLIENT_ID to your authorized OAuth client ID.");
	const fetchImpl: FetchImpl = ctrl.fetch ?? fetch;
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const nonce = randomUUID();
	const machineId = readMachineId();

	const authUrl =
		`${QODER_WEB_BASE_URL}/device/selectAccounts` +
		`?challenge=${challenge}&challenge_method=S256&nonce=${nonce}` +
		`&machine_id=${encodeURIComponent(machineId)}&client_id=${encodeURIComponent(clientId)}`;

	ctrl.onAuth?.({
		url: authUrl,
		instructions: "Open this URL, sign in to Qoder, and approve the login.",
	});
	ctrl.onProgress?.("Waiting for Qoder approval...");

	const pollUrl =
		`${QODER_OPENAPI_BASE_URL}/api/v1/deviceToken/poll` +
		`?nonce=${nonce}&verifier=${verifier}&challenge_method=S256`;

	const payload = await pollOAuthDeviceCodeFlow<QoderDeviceTokenResponse>({
		expiresInSeconds: DEVICE_FLOW_EXPIRY_SECONDS,
		intervalSeconds: DEVICE_FLOW_POLL_INTERVAL_SECONDS,
		signal: ctrl.signal,
		poll: async () => {
			const response = await fetchImpl(pollUrl, {
				method: "GET",
				headers: { Accept: "application/json" },
				signal: ctrl.signal,
			});
			// Qoder returns 404 while the user has not yet approved in the browser.
			if (response.status === 404) return { status: "pending" };
			if (!response.ok) {
				return { status: "failed", message: `Qoder device poll failed with status ${response.status}` };
			}
			const body = (await response.json()) as QoderDeviceTokenResponse;
			if (typeof body.token === "string" && body.token.length > 0) {
				return { status: "complete", value: body };
			}
			return { status: "pending" };
		},
	});

	let expiresAtMs = Number.NaN;
	if (payload.expires_at) {
		expiresAtMs = new Date(payload.expires_at).getTime();
	} else if (typeof payload.expires_in === "number") {
		expiresAtMs = Date.now() + payload.expires_in * 1000;
	}
	return {
		access: payload.token,
		refresh: payload.refresh_token ?? "",
		expires: toExpiryMs(
			Number.isFinite(expiresAtMs) ? expiresAtMs : undefined,
			Date.now() + ACCESS_TOKEN_CLIENT_SKEW_MS,
		),
	};
}

/** Refresh a Qoder access token with a stored device refresh token. */
export async function refreshQoderToken(refreshToken: string, fetchOverride?: FetchImpl): Promise<OAuthCredentials> {
	if (!refreshToken) {
		throw new AIError.OAuthError("No Qoder refresh token available", { kind: "validation", provider: "qoder" });
	}
	const fetchImpl: FetchImpl = fetchOverride ?? fetch;
	const response = await fetchImpl(`${QODER_OPENAPI_BASE_URL}/api/v1/deviceToken/refresh`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Accept: "application/json" },
		body: JSON.stringify({ refresh_token: refreshToken }),
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new AIError.OAuthError(`Qoder token refresh failed (${response.status}): ${detail}`, {
			kind: "token-refresh",
			provider: "qoder",
			status: response.status,
		});
	}
	const body = (await response.json()) as QoderRefreshResponse;
	if (typeof body.device_token !== "string" || body.device_token.length === 0) {
		throw new AIError.OAuthError("Qoder token refresh response missing device_token", {
			kind: "validation",
			provider: "qoder",
		});
	}
	const expiresAtMs = body.expires_at ? new Date(body.expires_at).getTime() : Number.NaN;
	return {
		access: body.device_token,
		refresh: body.refresh_token ?? refreshToken,
		expires: toExpiryMs(Number.isFinite(expiresAtMs) ? expiresAtMs : undefined, Date.now() + 3_600_000),
	};
}
