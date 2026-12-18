/**
 * `login "custom" hook="devin-windsurf"`: Windsurf Enterprise seats cannot finish
 * the Devin-native app.devin.ai flow, so this drives the Windsurf editor
 * authorize page (PKCE + loopback callback) and exchanges the code for the
 * seat's raw API key, the same key the Devin CLI stores, plus the hosts the
 * seat is served from. `store-as "devin"` files it as a `devin` credential.
 *
 * `hook="devin-windsurf-manual"` is the SSH/remote variant of `devin auth login
 * --force-manual-token-flow`: the sign-in page shows a token to paste back.
 */
import {
	type ExchangePKCEAuthorizationCodeResponse,
	ExchangePKCEAuthorizationCodeRequestSchema,
	ExchangePKCEAuthorizationCodeResponseSchema,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import {
	DEVIN_DEFAULT_BASE_URL,
	DEVIN_USER_AGENT_HEADER,
	formatDevinCredential,
	parseDevinHostUrl,
} from "@oh-my-pi/pi-catalog/wire/devin";
import { decodeDevinUnaryMessage } from "@oh-my-pi/pi-catalog/wire/devin-proto";
import * as AIError from "../../error";
import { OAuthCallbackFlow } from "./callback-server";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

const WINDSURF_WEBSITE_URL = "https://windsurf.com";
const EXCHANGE_PATH = "/exa.seat_management_pb.SeatManagementService/ExchangePKCEAuthorizationCode";
/** Redirect target that makes the sign-in page display the token instead of redirecting. */
const MANUAL_REDIRECT_URI = "chisel-show-auth-token";
/** Marks a pasted token as a PKCE authorization code rather than a seat key. */
const PKCE_TOKEN_PREFIX = "wspkce$";

class DevinWindsurfFlow extends OAuthCallbackFlow {
	#verifier = "";

	constructor(ctrl: OAuthController) {
		// The CLI binds `127.0.0.1:0` and lets the OS pick the port.
		super(ctrl, { preferredPort: 0, callbackHostname: "127.0.0.1" });
	}

	/** Same state format as the official CLI. */
	override generateState(): string {
		return crypto.randomUUID();
	}

	async generateAuthUrl(state: string, redirectUri: string): Promise<{ url: string; instructions?: string }> {
		const { verifier, challenge } = await generatePKCE();
		this.#verifier = verifier;
		const params = new URLSearchParams({
			response_type: "code",
			redirect_uri: redirectUri,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			prompt: "login",
			redirect_parameters_type: "query",
		});
		return {
			url: `${WINDSURF_WEBSITE_URL}/editor/signin?${params}`,
			instructions: "Sign in with your Windsurf (Enterprise) account in your browser.",
		};
	}

	/** The seat key neither expires nor refreshes; the hook keeps only `access`. */
	async exchangeToken(code: string): Promise<OAuthCredentials> {
		const access = await exchangeWindsurfCode(code, this.#verifier, this.ctrl);
		return { access, refresh: "", expires: Number.POSITIVE_INFINITY };
	}
}

/** Sign-in URL of the CLI's manual Windsurf flow. */
export function windsurfManualAuthorizeUrl(state: string, challenge: string): string {
	const clientId = process.env.PI_AI_WINDSURF_MANUAL_CLIENT_ID?.trim();
	if (!clientId) throw new Error("Set PI_AI_WINDSURF_MANUAL_CLIENT_ID to your authorized OAuth client ID.");
	const params = new URLSearchParams({
		response_type: "token",
		client_id: clientId,
		redirect_uri: MANUAL_REDIRECT_URI,
		state,
		code_challenge: challenge,
		code_challenge_method: "S256",
		prompt: "login",
		redirect_parameters_type: "query",
	});
	return `${WINDSURF_WEBSITE_URL}/windsurf/signin?${params}`;
}

/** The exchange returns the `g`-prefixed wire form (`gsk-ws-…`); RPCs authenticate with the raw key. */
function rawSeatKey(key: string): string {
	return key.startsWith("gsk-") ? key.slice(1) : key;
}

/**
 * The stored seat credential: the raw key plus the hosts the exchange
 * resolved. A host outside the Codeium/Windsurf/Devin domains is dropped, so
 * requests keep the default host.
 */
function windsurfCredential(response: ExchangePKCEAuthorizationCodeResponse): string {
	return formatDevinCredential(rawSeatKey(response.apiKey), {
		apiServerUrl: parseDevinHostUrl(response.apiServerUrl),
		webappUrl: parseDevinHostUrl(response.devinWebappHost),
		devinApiUrl: parseDevinHostUrl(response.devinApiUrl),
	});
}

/** Exchanges an authorization code for the stored seat credential (raw `sk-ws-…` key and hosts). */
export async function exchangeWindsurfCode(
	code: string,
	verifier: string,
	ctrl: Pick<OAuthController, "fetch" | "signal">,
): Promise<string> {
	const request = create(ExchangePKCEAuthorizationCodeRequestSchema, {
		authorizationCode: code,
		codeVerifier: verifier,
	});
	const response = await (ctrl.fetch ?? fetch)(`${DEVIN_DEFAULT_BASE_URL}${EXCHANGE_PATH}`, {
		method: "POST",
		// Any other content type is answered with 200 and an empty body.
		headers: {
			"content-type": "application/proto",
			"connect-protocol-version": "1",
			accept: "*/*",
			...DEVIN_USER_AGENT_HEADER,
		},
		body: toBinary(ExchangePKCEAuthorizationCodeRequestSchema, request),
		signal: ctrl.signal,
	});
	if (!response.ok) {
		const detail = await response.text().catch(() => "");
		throw new AIError.OAuthError(`Windsurf code exchange failed: ${response.status} ${detail}`.trim(), {
			kind: "token-exchange",
			provider: "devin-windsurf",
			status: response.status,
		});
	}
	const body = new Uint8Array(await response.arrayBuffer());
	const decoded = decodeDevinUnaryMessage(ExchangePKCEAuthorizationCodeResponseSchema, body);
	if (!decoded?.apiKey) {
		throw new AIError.OAuthError("Windsurf code exchange returned no API key", {
			kind: "validation",
			provider: "devin-windsurf",
		});
	}
	return windsurfCredential(decoded);
}

/**
 * Redeems a token pasted from the manual sign-in page. A `wspkce$` token is a
 * PKCE authorization code and goes through the code exchange; any other token
 * is the seat key itself.
 */
export async function redeemWindsurfToken(
	pasted: string,
	verifier: string,
	ctrl: Pick<OAuthController, "fetch" | "signal">,
): Promise<string> {
	const token = pasted.trim();
	if (token.startsWith(PKCE_TOKEN_PREFIX)) {
		return exchangeWindsurfCode(token.slice(PKCE_TOKEN_PREFIX.length), verifier, ctrl);
	}
	if (!token) {
		throw new AIError.OAuthError("No Windsurf token was pasted", {
			kind: "validation",
			provider: "devin-windsurf-manual",
		});
	}
	return rawSeatKey(token);
}

export async function loginDevinWindsurfHook(ctrl: OAuthController): Promise<string> {
	return (await new DevinWindsurfFlow(ctrl).login()).access;
}

export async function loginDevinWindsurfManualHook(ctrl: OAuthController): Promise<string> {
	if (!ctrl.onManualCodeInput && !ctrl.onPrompt) {
		throw new AIError.OnPromptRequiredError("Devin (Windsurf Enterprise, paste token)");
	}
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError("Windsurf sign-in cancelled");
	const { verifier, challenge } = await generatePKCE();
	ctrl.onAuth?.({
		url: windsurfManualAuthorizeUrl(crypto.randomUUID(), challenge),
		instructions: "Sign in with your Windsurf (Enterprise) account in any browser, then paste the token it shows.",
	});
	const pasted = await (ctrl.onManualCodeInput
		? ctrl.onManualCodeInput(ctrl.signal)
		: ctrl.onPrompt!({ message: "Paste the token from the sign-in page", secret: true }));
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError("Windsurf sign-in cancelled");
	return redeemWindsurfToken(pasted, verifier, ctrl);
}
