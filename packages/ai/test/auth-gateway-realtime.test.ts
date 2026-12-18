import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { startAuthGateway } from "@oh-my-pi/pi-ai/auth-gateway";
import type { AuthGatewayServerHandle } from "@oh-my-pi/pi-ai/auth-gateway/types";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

const OAUTH_ACCESS_TOKEN = "grok-build-access-token";

interface FakeUpstreamState {
	authorization: string | null;
	path: string;
	sockets: Bun.ServerWebSocket<unknown>[];
	/** Frames queued by the test, sent to every socket as it opens. */
	onOpenSend: string[];
	/** Resolves when the next upstream socket opens (buffers one open ahead). */
	nextOpen(): Promise<void>;
	/** The next frame the upstream receives, buffered or awaited. */
	nextMessage(): Promise<string | Uint8Array>;
	/** The next upstream close, buffered or awaited. */
	nextClose(): Promise<{ code: number; reason: string }>;
}

interface FakeUpstream {
	server: ReturnType<typeof Bun.serve>;
	baseUrl: string;
	state: FakeUpstreamState;
}

function startFakeUpstream(): FakeUpstream {
	const openWaiters: Array<() => void> = [];
	const messageWaiters: Array<(frame: string | Uint8Array) => void> = [];
	const closeWaiters: Array<(close: { code: number; reason: string }) => void> = [];
	const bufferedMessages: Array<string | Uint8Array> = [];
	const bufferedCloses: Array<{ code: number; reason: string }> = [];
	let unclaimedOpens = 0;
	const state: FakeUpstreamState = {
		authorization: null,
		path: "",
		sockets: [],
		onOpenSend: [],
		nextOpen() {
			if (unclaimedOpens > 0) {
				unclaimedOpens -= 1;
				return Promise.resolve();
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			openWaiters.push(resolve);
			return promise;
		},
		nextMessage() {
			const buffered = bufferedMessages.shift();
			if (buffered !== undefined) return Promise.resolve(buffered);
			const { promise, resolve } = Promise.withResolvers<string | Uint8Array>();
			messageWaiters.push(resolve);
			return promise;
		},
		nextClose() {
			const buffered = bufferedCloses.shift();
			if (buffered !== undefined) return Promise.resolve(buffered);
			const { promise, resolve } = Promise.withResolvers<{ code: number; reason: string }>();
			closeWaiters.push(resolve);
			return promise;
		},
	};
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, server) {
			const url = new URL(req.url);
			state.path = `${url.pathname}${url.search}`;
			state.authorization = req.headers.get("authorization");
			if (server.upgrade(req)) return undefined as never;
			return new Response("no upgrade", { status: 400 });
		},
		websocket: {
			open(ws) {
				state.sockets.push(ws);
				for (const frame of state.onOpenSend) ws.send(frame);
				const waiter = openWaiters.shift();
				if (waiter) waiter();
				else unclaimedOpens += 1;
			},
			message(_ws, message) {
				const frame = typeof message === "string" ? message : new Uint8Array(message);
				const waiter = messageWaiters.shift();
				if (waiter) waiter(frame);
				else bufferedMessages.push(frame);
			},
			close(_ws, code, reason) {
				const waiter = closeWaiters.shift();
				if (waiter) waiter({ code, reason });
				else bufferedCloses.push({ code, reason });
			},
		},
	});
	return { server, baseUrl: `http://127.0.0.1:${server.port}/v1`, state };
}

/** Open a client WebSocket to the gateway, resolving on open and rejecting on failure. */
function connectClient(url: string, headers?: Record<string, string>): Promise<WebSocket> {
	const { promise, resolve, reject } = Promise.withResolvers<WebSocket>();
	const socket: WebSocket = Reflect.construct(WebSocket, [
		url,
		{ headers: headers ?? {} } satisfies Bun.WebSocketOptions,
	]);
	socket.onopen = () => resolve(socket);
	socket.onerror = () => reject(new Error("client websocket refused"));
	return promise;
}

describe("auth-gateway realtime", () => {
	let storage: AuthStorage;
	let gateway: AuthGatewayServerHandle;
	let upstream: FakeUpstream;

	function gatewayWsUrl(model: string): string {
		return `${gateway.url.replace("http", "ws")}/v1/realtime?model=${encodeURIComponent(model)}`;
	}

	beforeEach(async () => {
		storage = await AuthStorage.create(":memory:");
		storage.keys.setRuntime("xai", "xai-runtime-secret");
		upstream = startFakeUpstream();
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [],
			storage,
			resolveModel: () => undefined,
			version: "test",
			realtimeUpstreamBaseUrls: {
				xai: upstream.baseUrl,
				"xai-grok-build": upstream.baseUrl,
			},
		});
	});

	afterEach(async () => {
		await gateway.close();
		upstream.server.stop(true);
		storage.close();
		vi.restoreAllMocks();
	});

	it("relays frames verbatim in both directions and injects the credential", async () => {
		upstream.state.onOpenSend.push(JSON.stringify({ type: "session.created", session: { id: "s1" } }));
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));

		const firstInbound = Promise.withResolvers<string>();
		const secondInbound = Promise.withResolvers<string>();
		const inbound: string[] = [];
		client.onmessage = event => {
			if (typeof event.data !== "string") return;
			inbound.push(event.data);
			if (inbound.length === 1) firstInbound.resolve(event.data);
			if (inbound.length === 2) secondInbound.resolve(event.data);
		};
		await upstream.state.nextOpen();

		expect(upstream.state.authorization).toBe("Bearer xai-runtime-secret");
		expect(upstream.state.path).toBe("/v1/realtime?model=grok-voice-latest");
		expect(JSON.parse(await firstInbound.promise)).toMatchObject({ type: "session.created" });

		client.send(JSON.stringify({ type: "session.update", session: { voice: "eve" } }));
		const relayed = await upstream.state.nextMessage();
		expect(JSON.parse(relayed as string)).toEqual({ type: "session.update", session: { voice: "eve" } });

		upstream.state.sockets[0].send(JSON.stringify({ type: "response.output_audio.delta", delta: "AAAA" }));
		expect(JSON.parse(await secondInbound.promise)).toEqual({ type: "response.output_audio.delta", delta: "AAAA" });
		client.close();
	});
	it("injects the OAuth access token for xai-grok-build", async () => {
		await storage.credentials.set("xai-grok-build", {
			type: "oauth",
			access: OAUTH_ACCESS_TOKEN,
			refresh: "grok-build-refresh",
			expires: Date.now() + 3_600_000,
			accountId: "build-account",
		});
		const client = await connectClient(gatewayWsUrl("xai-grok-build/grok-voice-latest"));
		await upstream.state.nextOpen();
		expect(upstream.state.authorization).toBe(`Bearer ${OAUTH_ACCESS_TOKEN}`);
		expect(upstream.state.path).toBe("/v1/realtime?model=grok-voice-latest");
		client.close();
	});

	it("mirrors the upstream close downstream", async () => {
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));
		await upstream.state.nextOpen();
		const closed = Promise.withResolvers<{ code: number; reason: string }>();
		client.onclose = event => closed.resolve({ code: event.code, reason: event.reason });
		upstream.state.sockets[0].close(1011, "upstream exploded");
		const close = await closed.promise;
		expect(close.code).toBe(1011);
		expect(close.reason).toBe("upstream exploded");
	});

	it("closes the upstream when the client disconnects", async () => {
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));
		await upstream.state.nextOpen();
		client.close(1000, "hang up");
		const close = await upstream.state.nextClose();
		expect(close.code).toBe(1000);
	});

	it("relays binary frames verbatim", async () => {
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));
		await upstream.state.nextOpen();
		const bytes = new Uint8Array([0, 1, 2, 250, 255]);
		client.send(bytes);
		expect(await upstream.state.nextMessage()).toEqual(bytes);
		client.close();
	});

	it("records turn usage from response.done frames", async () => {
		const observed: unknown[] = [];
		vi.spyOn(storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));
		await upstream.state.nextOpen();
		upstream.state.sockets[0].send(
			JSON.stringify({
				type: "response.done",
				response: {
					usage: {
						input_tokens: 100,
						output_tokens: 30,
						total_tokens: 130,
						input_token_details: { cached_tokens: 25 },
					},
				},
			}),
		);
		await waitFor(() => observed.length === 1, "usage observation");
		expect(observed[0]).toMatchObject({
			provider: "xai",
			model: "grok-voice-latest",
			usage: { input: 75, output: 30, cacheRead: 25, cacheWrite: 0 },
		});
		client.close();
	});

	it("ignores malformed response.done frames without recording usage", async () => {
		const observed: unknown[] = [];
		vi.spyOn(storage.usage, "observe").mockImplementation(entry => observed.push(entry));
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"));
		await upstream.state.nextOpen();
		upstream.state.sockets[0].send(JSON.stringify({ type: "response.done", response: { usage: null } }));
		upstream.state.sockets[0].send(
			JSON.stringify({ type: "response.done", response: { usage: { output_tokens: 12 } } }),
		);
		await waitFor(() => observed.length === 1, "usage observation");
		expect(observed[0]).toMatchObject({ usage: { input: 0, output: 12 } });
		client.close();
	});

	it("rejects unqualified model ids with a 400 before upgrading", async () => {
		const response = await fetch(`${gateway.url}/v1/realtime?model=grok-voice-latest`);
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ error: { code: 400 } });
	});

	it("rejects providers without a realtime endpoint", async () => {
		const response = await fetch(`${gateway.url}/v1/realtime?model=anthropic/some-voice`);
		expect(response.status).toBe(400);
		expect(((await response.json()) as { error: { message: string } }).error.message).toContain(
			'Provider "anthropic" has no realtime endpoint known to this gateway',
		);
	});

	it("answers 401 without a credential for the provider", async () => {
		const response = await fetch(`${gateway.url}/v1/realtime?model=xai-grok-build/grok-voice-latest`);
		expect(response.status).toBe(401);
	});

	it("answers 502 when the upstream endpoint is unreachable", async () => {
		await gateway.close();
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [],
			storage,
			resolveModel: () => undefined,
			version: "test",
			realtimeUpstreamBaseUrls: { xai: "http://127.0.0.1:1/v1" },
		});
		const response = await fetch(`${gateway.url}/v1/realtime?model=xai/grok-voice-latest`);
		expect(response.status).toBe(502);
	});

	it("requires the gateway bearer when tokens are configured", async () => {
		await gateway.close();
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: ["gateway-token"],
			storage,
			resolveModel: () => undefined,
			version: "test",
			realtimeUpstreamBaseUrls: { xai: upstream.baseUrl },
		});
		const response = await fetch(`${gateway.url}/v1/realtime?model=xai/grok-voice-latest`);
		expect(response.status).toBe(401);
		const client = await connectClient(gatewayWsUrl("xai/grok-voice-latest"), {
			Authorization: "Bearer gateway-token",
		});
		await upstream.state.nextOpen();
		expect(upstream.state.authorization).toBe("Bearer xai-runtime-secret");
		client.close();
	});
});

/** Wait until `condition` holds, or throw after two seconds. */
async function waitFor(condition: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 2000;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
		await Bun.sleep(10);
	}
}

describe("auth-gateway codex live relay", () => {
	const CODEX_ACCESS_TOKEN = "codex-access-token";
	let storage: AuthStorage;
	let gateway: AuthGatewayServerHandle;
	let codex: ReturnType<typeof Bun.serve>;
	const signals: Array<{ path: string; headers: Headers; body: string }> = [];
	const sidebands: Array<{ path: string; headers: Headers }> = [];
	let previousCodexVersion: string | undefined;

	beforeEach(async () => {
		previousCodexVersion = process.env.PI_AI_CODEX_VERSION;
		process.env.PI_AI_CODEX_VERSION = "0.0.0-test";
		signals.length = 0;
		sidebands.length = 0;
		codex = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(req, server) {
				const url = new URL(req.url);
				if (req.method === "POST") {
					signals.push({ path: `${url.pathname}${url.search}`, headers: req.headers, body: await req.text() });
					return new Response("v=0 answer", { status: 201, headers: { Location: "/v1/realtime/calls/rtc_test" } });
				}
				sidebands.push({ path: url.pathname, headers: req.headers });
				if (server.upgrade(req, { data: undefined })) return undefined as never;
				return new Response("no upgrade", { status: 400 });
			},
			websocket: {
				open(ws) {
					ws.send(JSON.stringify({ type: "session.started" }));
				},
				message() {},
			},
		});
		storage = await AuthStorage.create(":memory:");
		await storage.credentials.set("openai-codex", {
			type: "oauth",
			access: CODEX_ACCESS_TOKEN,
			refresh: "codex-refresh",
			expires: Date.now() + 3_600_000,
		});
		const codexBase = `http://127.0.0.1:${codex.port}`;
		gateway = startAuthGateway({
			bind: "127.0.0.1:0",
			bearerTokens: [],
			storage,
			resolveModel: () => undefined,
			version: "test",
			codexLiveUpstream: {
				signalingUrl: `${codexBase}/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas`,
				sidebandUrl: callId => `${codexBase.replace("http", "ws")}/v1/live/${callId}`,
			},
		});
	});

	afterEach(async () => {
		await gateway.close();
		codex.stop(true);
		storage.close();
		if (previousCodexVersion === undefined) delete process.env.PI_AI_CODEX_VERSION;
		else process.env.PI_AI_CODEX_VERSION = previousCodexVersion;
	});

	function sidebandUrl(callId: string): string {
		return `${gateway.url.replace("http", "ws")}/v1/realtime?model=openai-codex%2Flive&call_id=${callId}`;
	}

	it("signals Codex with the gateway's login and relays the call's sideband once", async () => {
		const offer = JSON.stringify({ sdp: "v=0 offer", session: { voice: "cove" } });
		const response = await fetch(`${gateway.url}/v1/realtime/calls?model=openai-codex%2Flive`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: offer,
		});
		expect(response.status).toBe(201);
		expect(await response.text()).toBe("v=0 answer");
		expect(response.headers.get("location")).toBe("/v1/realtime/calls/rtc_test");

		const [signal] = signals;
		expect(signal.path).toBe("/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas");
		expect(signal.body).toBe(offer);
		expect(signal.headers.get("authorization")).toBe(`Bearer ${CODEX_ACCESS_TOKEN}`);
		expect(signal.headers.get("openai-alpha")).toBe("quicksilver=v2");

		const client = await connectClient(sidebandUrl("rtc_test"));
		const first = Promise.withResolvers<string>();
		client.onmessage = event => first.resolve(String(event.data));
		expect(JSON.parse(await first.promise)).toEqual({ type: "session.started" });
		const [sideband] = sidebands;
		expect(sideband.path).toBe("/v1/live/rtc_test");
		expect(sideband.headers.get("authorization")).toBe(`Bearer ${CODEX_ACCESS_TOKEN}`);
		expect(sideband.headers.get("x-session-id")).toBe(signal.headers.get("x-session-id"));
		client.close();

		// An attached call cannot be joined again.
		await expect(connectClient(sidebandUrl("rtc_test"))).rejects.toThrow("client websocket refused");
	});

	it("refuses a sideband for a call it never signaled", async () => {
		await expect(connectClient(sidebandUrl("rtc_unknown"))).rejects.toThrow("client websocket refused");
		expect(sidebands).toEqual([]);
	});
});
