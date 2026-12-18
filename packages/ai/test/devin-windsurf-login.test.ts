import { beforeEach, afterEach, expect, it } from "bun:test";
import { streamDevin } from "@oh-my-pi/pi-ai/providers/devin";
import {
	exchangeWindsurfCode,
	loginDevinWindsurfHook,
	loginDevinWindsurfManualHook,
} from "@oh-my-pi/pi-ai/registry/oauth/devin-windsurf";
import {
	ExchangePKCEAuthorizationCodeRequestSchema,
	ExchangePKCEAuthorizationCodeResponseSchema,
	GetChatMessageResponseSchema,
	StopReason,
} from "@oh-my-pi/pi-catalog/discovery/devin-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { parseDevinCredential } from "@oh-my-pi/pi-catalog/wire/devin";
import { captureFetch, modelFixture, userContext } from "./helpers/uai9";

const EXCHANGE_URL =
	"https://server.codeium.com/exa.seat_management_pb.SeatManagementService/ExchangePKCEAuthorizationCode";

function exchangeBody(
	apiKey: string,
	hosts: { apiServerUrl?: string; devinWebappHost?: string } = {},
): Uint8Array<ArrayBuffer> {
	const response = create(ExchangePKCEAuthorizationCodeResponseSchema, { apiKey, name: "Test User", ...hosts });
	return toBinary(ExchangePKCEAuthorizationCodeResponseSchema, response);
}

const challengeOf = (verifier: string) => new Bun.CryptoHasher("sha256").update(verifier).digest("base64url");

it("binds the Windsurf authorize PKCE challenge to the exchange verifier on an OS-picked loopback port and returns a raw key", async () => {
	let authorize: URL | undefined;
	const probe = captureFetch(() => new Response(exchangeBody("gsk-ws-01-synthetic")));
	expect(
		await loginDevinWindsurfHook({
			fetch: probe.fetch,
			onAuth(info) {
				authorize = new URL(info.url);
				const callback = new URL(authorize.searchParams.get("redirect_uri") ?? "");
				callback.searchParams.set("code", "auth-code");
				callback.searchParams.set("state", authorize.searchParams.get("state") ?? "");
				void fetch(callback).catch(() => {});
			},
		}),
	).toBe("sk-ws-01-synthetic");
	expect(authorize?.origin + (authorize?.pathname ?? "")).toBe("https://windsurf.com/editor/signin");
	expect(authorize?.searchParams.get("code_challenge_method")).toBe("S256");
	const redirect = new URL(authorize?.searchParams.get("redirect_uri") ?? "");
	expect(redirect.hostname).toBe("127.0.0.1");
	// The official CLI binds `127.0.0.1:0`; the old pinned port must not come back.
	expect(redirect.port).not.toBe("59654");
	expect(probe.requests).toHaveLength(1);
	const { url, headers, body } = probe.requests[0];
	expect(url).toBe(EXCHANGE_URL);
	expect(headers.get("content-type")).toBe("application/proto");
	if (!(body instanceof Uint8Array)) throw new Error("Expected a protobuf body");
	const sent = fromBinary(ExchangePKCEAuthorizationCodeRequestSchema, body);
	expect(sent.authorizationCode).toBe("auth-code");
	expect(authorize?.searchParams.get("code_challenge")).toBe(challengeOf(sent.codeVerifier));
});

it("routes a seat's chat to the API server its exchange returned", async () => {
	const stored = await exchangeWindsurfCode("code", "verifier", {
		fetch: async () =>
			new Response(
				exchangeBody("gsk-ws-01-tenant", {
					apiServerUrl: "https://server.enterprise.windsurf.com/",
					devinWebappHost: "app.devin.ai",
				}),
			),
	});
	const model = modelFixture({
		id: "swe-1-6",
		name: "SWE-1.6",
		api: "devin-agent",
		provider: "devin",
		baseUrl: "https://server.codeium.com",
		maxTokens: 64_000,
	});
	const chatFrame = toBinary(
		GetChatMessageResponseSchema,
		create(GetChatMessageResponseSchema, { messageId: "m", stopReason: StopReason.STOP_PATTERN }),
	);
	const framed = new Uint8Array(5 + chatFrame.length);
	new DataView(framed.buffer).setUint32(1, chatFrame.length, false);
	framed.set(chatFrame, 5);
	const probe = captureFetch(() => new Response(framed));
	const result = await streamDevin(model, userContext("hi", 1), { apiKey: stored, fetch: probe.fetch }).result();

	expect(result.stopReason).toBe("stop");
	expect(probe.requests.map(request => request.url)).toEqual([
		"https://server.enterprise.windsurf.com/exa.api_server_pb.ApiServerService/GetChatMessage",
	]);
});

it("drops a host outside the Codeium/Windsurf/Devin domains so the key keeps the default host", async () => {
	const body = exchangeBody("sk-ws-01-raw", { apiServerUrl: "https://server.codeium.com.evil.example" });
	expect(await exchangeWindsurfCode("code", "verifier", { fetch: async () => new Response(body) })).toBe(
		"sk-ws-01-raw",
	);
});

it("keeps raw Windsurf keys and ignores unknown varint fields", async () => {
	const key = "sk-ws-01-raw";
	// Field 9 as a varint was rejected by the old hand-rolled decoder.
	const body = Uint8Array.from([...exchangeBody(key), 0x48, 0x01]);
	expect(await exchangeWindsurfCode("code", "verifier", { fetch: async () => new Response(body) })).toBe(key);
});

it.each([
	[200, /returned no API key/],
	[401, /exchange failed: 401 .*unauthenticated/],
] as const)("surfaces Windsurf exchange failure for HTTP %s", async (status, error) => {
	const body = status === 200 ? exchangeBody("") : '{"code":"unauthenticated"}';
	await expect(
		exchangeWindsurfCode("code", "verifier", { fetch: async () => new Response(body, { status }) }),
	).rejects.toThrow(error);
});

const savedId = process.env.PI_AI_WINDSURF_MANUAL_CLIENT_ID;
beforeEach(() => {
	process.env.PI_AI_WINDSURF_MANUAL_CLIENT_ID = "test-client";
});
afterEach(() => {
	if (savedId === undefined) delete process.env.PI_AI_WINDSURF_MANUAL_CLIENT_ID;
	else process.env.PI_AI_WINDSURF_MANUAL_CLIENT_ID = savedId;
});
it("manual login opens the CLI's show-token sign-in and exchanges a pasted wspkce$ code with the matching verifier", async () => {
	let authorizeUrl: URL | undefined;
	const probe = captureFetch(
		() => new Response(exchangeBody("gsk-ws-01-manual", { apiServerUrl: "https://server.enterprise.windsurf.com" })),
	);
	const stored = await loginDevinWindsurfManualHook({
		onAuth: info => {
			authorizeUrl = new URL(info.url);
		},
		onManualCodeInput: async () => "  wspkce$pasted-code\n",
		fetch: probe.fetch,
	});

	expect(`${authorizeUrl?.origin}${authorizeUrl?.pathname}`).toBe("https://windsurf.com/windsurf/signin");
	expect(authorizeUrl?.searchParams.get("response_type")).toBe("token");
	expect(authorizeUrl?.searchParams.get("client_id")).toBe("test-client");
	expect(authorizeUrl?.searchParams.get("redirect_uri")).toBe("chisel-show-auth-token");
	const { body } = probe.requests[0] ?? {};
	if (!(body instanceof Uint8Array)) throw new Error("Expected a protobuf body");
	const sent = fromBinary(ExchangePKCEAuthorizationCodeRequestSchema, body);
	expect(sent.authorizationCode).toBe("pasted-code");
	expect(challengeOf(sent.codeVerifier)).toBe(authorizeUrl?.searchParams.get("code_challenge") ?? "");
	expect(parseDevinCredential(stored)).toEqual({
		token: "sk-ws-01-manual",
		apiServerUrl: "https://server.enterprise.windsurf.com",
	});
});

it("manual login stores a pasted seat key as the raw key without an exchange", async () => {
	const probe = captureFetch(() => new Response(null, { status: 500 }));
	const stored = await loginDevinWindsurfManualHook({
		onManualCodeInput: async () => "gsk-ws-01-pasted",
		fetch: probe.fetch,
	});
	expect(stored).toBe("sk-ws-01-pasted");
	expect(probe.requests).toEqual([]);
});
