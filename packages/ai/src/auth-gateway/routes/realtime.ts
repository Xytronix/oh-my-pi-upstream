/**
 * Realtime voice reverse proxy: `GET /v1/realtime` (WebSocket upgrade).
 *
 * Live voice clients (omp `/live`, browser realtime SDKs) speak the
 * OpenAI-Realtime event protocol over a WebSocket. The upstream endpoints
 * that terminate those sessions (xAI `wss://api.x.ai/v1/realtime`, OpenAI
 * `wss://api.openai.com/v1/realtime`) are exactly the ones the gateway's
 * OAuth/API-key credential machinery already fronts for HTTP, so this route
 * is an opaque bidirectional pipe: no frame is parsed, rewritten, or
 * re-dialected. The only gateway work is endpoint resolution, credential
 * injection, and best-effort usage observation.
 *
 * Verified upstream facts (2026-11-27, api.x.ai `grok-voice-latest`):
 * - xAI accepts and applies the OpenAI-GA `session.update` shape (nested
 *   `audio.output.voice` is honored), so a verbatim relay is correct for
 *   both dialects.
 * - Session lifecycle frames are JSON text; audio is base64 inside them,
 *   never binary — but binary frames relay verbatim anyway.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { Api, Model, Usage } from "../../types";
import type { ClientUsageIdentity } from "../../usage";
import { deterministicUuid } from "../../utils/deterministic-id";
import { ensureCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex";
import {
	buildCodexLiveSidebandUrl,
	CODEX_LIVE_SIGNALING_URL,
	codexLiveHeaders,
	parseCodexLiveCallId,
} from "@oh-my-pi/pi-catalog/wire/codex-live";
import { type AuthGatewayRouteOptions, recordGatewayUsage, resolveGatewayApiKey } from "../dispatch";
import { codedErrorResponse, resolveClientIdentity } from "../http";

/** Providers with a native OpenAI-Realtime-compatible WebSocket endpoint, mapped to its HTTP(S) base. */
export const REALTIME_UPSTREAM_BASE_URLS: Readonly<Record<string, string>> = {
	xai: "https://api.x.ai/v1",
	"xai-oauth": "https://api.x.ai/v1",
	"xai-grok-build": "https://api.x.ai/v1",
	openai: "https://api.openai.com/v1",
};

/** How long the upstream handshake may take before the client is refused. */
const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;

/**
 * The pipe's per-connection state, attached as `ServerWebSocket.data`.
 * Upstream frames that arrive before the downstream `open` handler fires
 * (Bun dispatches `open` asynchronously after `server.upgrade` returns)
 * queue here and flush on `open`.
 */
export interface RealtimeSocketData {
	upstream: WebSocket;
	/** The downstream client socket, set when Bun fires `open`. */
	client: Bun.ServerWebSocket<RealtimeSocketData> | undefined;
	/** Frames received from upstream before the client socket finished opening. */
	pendingUpstream: Array<string | Uint8Array>;
	clientOpen: boolean;
	closed: boolean;
	model: Model<Api>;
	clientIdentity: ClientUsageIdentity;
	peer: string;
	opts: AuthGatewayRouteOptions;
}

/** Live upstream sockets, closed with the server so shutdown does not hang. */
const activeUpstreams = new Set<WebSocket>();

/** Close every upstream realtime socket the proxy still holds. */
export function closeRealtimeUpstreams(): void {
	for (const upstream of activeUpstreams) {
		try {
			upstream.close(1001, "gateway shutdown");
		} catch {
			// already closed
		}
	}
	activeUpstreams.clear();
}

/**
 * Build the upstream realtime WebSocket URL: the provider's realtime base
 * with `/realtime` appended, the bare upstream model id in `?model=`, and
 * every other client query parameter (e.g. `intent`) forwarded verbatim.
 */
export function buildRealtimeUpstreamUrl(baseUrl: string, modelId: string, clientQuery: URLSearchParams): string {
	const url = new URL(baseUrl);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	url.pathname = `${url.pathname.replace(/\/+$/, "")}/realtime`;
	url.search = "";
	url.searchParams.set("model", modelId);
	for (const [key, value] of clientQuery) {
		if (key !== "model") url.searchParams.append(key, value);
	}
	return url.toString();
}

/**
 * Close codes a WebSocket endpoint may send: 1006 (abnormal) and 1015 (TLS)
 * are reserved and cannot appear in a close frame; forwarding them to
 * `close()` throws. Anything else outside the valid ranges degrades to a
 * normal closure.
 */
function sendableCloseCode(code: number): number {
	if (code === 1000 || code === 1001 || (code >= 1002 && code <= 1014) || (code >= 3000 && code <= 4999)) return code;
	return 1000;
}

/**
 * Extract turn usage from a downstream `response.done` frame, best-effort.
 * Both the OpenAI GA shape (`response.usage.input_tokens` /
 * `input_token_details.cached_tokens`) and xAI's matching token detail
 * fields map to the same buckets; anything unrecognized yields no usage
 * rather than a wrong one. Runs only on frames that already name the event,
 * so audio deltas never pay for a parse.
 */
function extractRealtimeUsage(data: string): Usage | undefined {
	if (data.length > 65_536 || !data.includes('"response.done"')) return undefined;
	let frame: unknown;
	try {
		frame = JSON.parse(data);
	} catch {
		return undefined;
	}
	if (typeof frame !== "object" || frame === null || !("response" in frame)) return undefined;
	const response = frame.response;
	if (typeof response !== "object" || response === null || !("usage" in response)) return undefined;
	const usage = response.usage;
	if (typeof usage !== "object" || usage === null) return undefined;
	const numberIn = (record: object, key: string): number => {
		if (!(key in record)) return 0;
		const value = (record as Record<string, unknown>)[key];
		return typeof value === "number" && Number.isFinite(value) ? value : 0;
	};
	const inputTotal = numberIn(usage, "input_tokens");
	const output = numberIn(usage, "output_tokens");
	let cached = 0;
	if ("input_token_details" in usage) {
		const details = usage.input_token_details;
		if (typeof details === "object" && details !== null) cached = numberIn(details, "cached_tokens");
	}
	const input = Math.max(0, inputTotal - cached);
	if (input + output + cached === 0) return undefined;
	return {
		input,
		output,
		cacheRead: cached,
		cacheWrite: 0,
		totalTokens: input + output + cached,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Provider whose realtime voice is a WebRTC call: Codex `/live`, signaled and side-banded here. */
export const CODEX_LIVE_PROVIDER = "openai-codex";

/** How long a signaled Codex call waits for its sideband before the gateway forgets it. */
const CODEX_LIVE_CALL_TTL_MS = 120_000;

/** Upper bound on a relayed Codex signaling body (an SDP offer plus the session instructions). */
const MAX_CODEX_LIVE_OFFER_BYTES = 1_048_576;

/**
 * A Codex call this gateway signaled, awaiting its sideband. The sideband must reach Codex with the
 * same account and session identity as the signaling request, and only the caller that signaled it
 * (same gateway bearer) may attach.
 */
interface CodexLiveCall {
	accessToken: string;
	sessionId: string;
	realtimeSessionId: string;
	callerDigest: string;
	expiresAt: number;
}

const codexLiveCalls = new Map<string, CodexLiveCall>();

function callerDigest(req: Request): string {
	return Bun.hash(req.headers.get("authorization") ?? "").toString(36);
}

function pruneCodexLiveCalls(now: number): void {
	for (const [callId, call] of codexLiveCalls) {
		if (call.expiresAt <= now) codexLiveCalls.delete(callId);
	}
}

/** Splits `?model=<provider>/<model>`, or answers why it cannot. */
function parseRealtimeModel(url: URL): { provider: string; modelId: string } | Response {
	const modelParam = url.searchParams.get("model")?.trim() ?? "";
	const slash = modelParam.indexOf("/");
	if (slash <= 0 || slash === modelParam.length - 1) {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Realtime model must be provider-qualified as <provider>/<model>; got "${modelParam || "(missing)"}"`,
		);
	}
	return { provider: modelParam.slice(0, slash), modelId: modelParam.slice(slash + 1) };
}

/**
 * A realtime model is never in the served catalog's chat rows, so the routes fabricate the minimal
 * identity the credential machinery reads: provider for the credential lookup, id for model-scoped
 * usage ranking and attribution. Cast: the synthetic model only carries the fields
 * resolveGatewayApiKey/modelKeyOptions read.
 */
function realtimeModel(provider: string, modelId: string): Model<Api> {
	return { id: modelId, name: modelId, provider, api: "openai-completions" } as Model<Api>;
}

/**
 * Realtime sessions outlive one turn, so sticky credential selection keys on the model itself rather
 * than a client session: every concurrent voice session of one deployment shares the same rotation policy.
 */
function realtimeCredentialSession(provider: string, modelId: string): string {
	return deterministicUuid(`realtime ${provider}/${modelId}`);
}

/**
 * Serve one `POST /v1/realtime/calls?model=openai-codex/<model>`: signal a Codex `/live` WebRTC call
 * with the gateway's `openai-codex` login. The body is Codex's `{ sdp, session }` JSON and goes
 * upstream verbatim; the answer is the SDP answer with a `Location` naming the call, whose sideband the
 * same caller then opens with `GET /v1/realtime?model=…&call_id=<id>`. Media flows directly between
 * the caller's peer and OpenAI; only signaling and the sideband pass through here.
 */
export async function handleRealtimeCall(opts: AuthGatewayRouteOptions, req: Request, peer: string): Promise<Response> {
	const target = parseRealtimeModel(new URL(req.url));
	if (target instanceof Response) return target;
	const { provider, modelId } = target;
	if (provider !== CODEX_LIVE_PROVIDER) {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Provider "${provider}" has no WebRTC call endpoint known to this gateway`,
		);
	}
	const offer = await req.text();
	if (!offer.trim()) return codedErrorResponse(400, "invalid_request_error", "Realtime call body is empty");
	if (offer.length > MAX_CODEX_LIVE_OFFER_BYTES) {
		return codedErrorResponse(413, "invalid_request_error", "Realtime call body is too large");
	}
	const apiKey = await resolveGatewayApiKey(
		opts,
		realtimeModel(provider, modelId),
		realtimeCredentialSession(provider, modelId),
		req.signal,
		peer,
	);
	if ("status" in apiKey) return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);

	await ensureCodexClientVersion(fetch, req.signal);
	const call = {
		accessToken: apiKey.apiKey,
		sessionId: crypto.randomUUID(),
		realtimeSessionId: crypto.randomUUID(),
	};
	let upstream: Response;
	try {
		upstream = await fetch(opts.codexLiveUpstream?.signalingUrl ?? CODEX_LIVE_SIGNALING_URL, {
			method: "POST",
			headers: { ...codexLiveHeaders(call), Accept: "*/*", "Content-Type": "application/json" },
			body: offer,
			signal: req.signal,
		});
	} catch (error) {
		logger.warn("auth-gateway codex live signaling failed", { peer, error: String(error) });
		return codedErrorResponse(502, "upstream_error", "Codex live signaling is unreachable");
	}
	const body = await upstream.text();
	if (!upstream.ok) {
		logger.warn("auth-gateway codex live signaling refused", { peer, status: upstream.status });
		return new Response(body, {
			status: upstream.status,
			headers: { "Content-Type": upstream.headers.get("content-type") ?? "text/plain" },
		});
	}
	const callId = parseCodexLiveCallId(upstream.headers.get("location"));
	if (!callId) return codedErrorResponse(502, "upstream_error", "Codex live signaling returned no call ID");
	const now = Date.now();
	pruneCodexLiveCalls(now);
	codexLiveCalls.set(callId, { ...call, callerDigest: callerDigest(req), expiresAt: now + CODEX_LIVE_CALL_TTL_MS });
	logger.info("auth-gateway codex live call signaled", { callId, peer });
	return new Response(body, {
		status: upstream.status,
		headers: {
			"Content-Type": upstream.headers.get("content-type") ?? "application/sdp",
			Location: `/v1/realtime/calls/${encodeURIComponent(callId)}`,
		},
	});
}

/**
 * Serve one `GET /v1/realtime` upgrade request.
 *
 * All failure modes before the upgrade are ordinary HTTP responses (400/401/
 * 404/502); Bun tolerates the awaited credential resolution and upstream dial
 * before `server.upgrade` because the client's handshake is answered only
 * when the upgrade completes. Once upgraded, the session is a pure relay in
 * both directions; the upstream's close code and reason mirror downstream.
 *
 * `openai-codex` sessions are the sideband of a call signaled through
 * {@link handleRealtimeCall} (`?call_id=` required); every other provider's
 * socket is its OpenAI-Realtime-compatible endpoint.
 */
export async function handleRealtimeUpgrade(
	opts: AuthGatewayRouteOptions,
	req: Request,
	server: { upgrade(req: Request, options?: { data?: RealtimeSocketData }): boolean },
	peer: string,
): Promise<Response | undefined> {
	const url = new URL(req.url);
	const target = parseRealtimeModel(url);
	if (target instanceof Response) return target;
	const { provider, modelId } = target;
	const model = realtimeModel(provider, modelId);

	if (provider === CODEX_LIVE_PROVIDER) {
		const callId = url.searchParams.get("call_id")?.trim() ?? "";
		if (!callId) {
			return codedErrorResponse(
				400,
				"invalid_request_error",
				"Codex realtime is a WebRTC call: POST /v1/realtime/calls first, then open this socket with ?call_id=",
			);
		}
		pruneCodexLiveCalls(Date.now());
		const call = codexLiveCalls.get(callId);
		if (!call || call.callerDigest !== callerDigest(req)) {
			return codedErrorResponse(404, "not_found_error", `No pending Codex live call "${callId}" for this caller`);
		}
		const response = await openRealtimePipe(opts, req, server, peer, {
			url: opts.codexLiveUpstream?.sidebandUrl(callId) ?? buildCodexLiveSidebandUrl(callId),
			headers: codexLiveHeaders(call),
			model,
		});
		// The sideband is attached: the call can no longer be joined.
		if (response === undefined) codexLiveCalls.delete(callId);
		return response;
	}

	const upstreamBase = opts.realtimeUpstreamBaseUrls?.[provider] ?? REALTIME_UPSTREAM_BASE_URLS[provider];
	if (!upstreamBase) {
		return codedErrorResponse(
			400,
			"invalid_request_error",
			`Provider "${provider}" has no realtime endpoint known to this gateway`,
		);
	}
	const apiKey = await resolveGatewayApiKey(
		opts,
		model,
		realtimeCredentialSession(provider, modelId),
		req.signal,
		peer,
	);
	if ("status" in apiKey) {
		return codedErrorResponse(apiKey.status, apiKey.type, apiKey.message);
	}
	return await openRealtimePipe(opts, req, server, peer, {
		url: buildRealtimeUpstreamUrl(upstreamBase, modelId, url.searchParams),
		headers: { Authorization: `Bearer ${apiKey.apiKey}` },
		model,
	});
}

/**
 * Dial the upstream realtime socket and, once it is open, upgrade the client onto the pipe.
 *
 * Message handlers attach to the upstream socket the moment it is created —
 * before the handshake resolves — because providers like xAI send
 * `session.created` immediately on connect, and a frame arriving between
 * `onopen` and handler attachment would otherwise be dropped silently.
 */
async function openRealtimePipe(
	opts: AuthGatewayRouteOptions,
	req: Request,
	server: { upgrade(req: Request, options?: { data?: RealtimeSocketData }): boolean },
	peer: string,
	upstreamTarget: { url: string; headers: Record<string, string>; model: Model<Api> },
): Promise<Response | undefined> {
	const { model } = upstreamTarget;
	const upstream: WebSocket = Reflect.construct(WebSocket, [
		upstreamTarget.url,
		{ headers: upstreamTarget.headers } satisfies Bun.WebSocketOptions,
	]);
	const data: RealtimeSocketData = {
		upstream,
		client: undefined,
		pendingUpstream: [],
		clientOpen: false,
		closed: false,
		model,
		clientIdentity: resolveClientIdentity(req.headers),
		peer,
		opts,
	};
	activeUpstreams.add(upstream);

	upstream.onmessage = event => {
		const frame = typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer);
		if (typeof frame === "string") {
			const usage = extractRealtimeUsage(frame);
			if (usage) recordGatewayUsage(data.opts.storage, data.model, data.clientIdentity, usage);
		}
		if (!data.clientOpen || data.client === undefined) {
			data.pendingUpstream.push(frame);
			return;
		}
		try {
			data.client.send(frame);
		} catch {
			// client socket closing; its close event owns the teardown
		}
	};
	upstream.onclose = event => {
		activeUpstreams.delete(upstream);
		if (data.closed) return;
		data.closed = true;
		try {
			data.client?.close(sendableCloseCode(event.code), event.reason?.slice(0, 120));
		} catch {
			// client already gone
		}
	};
	upstream.onerror = () => {
		// The close event that follows owns the teardown; nothing to report here.
	};

	const { promise: upstreamOpened, resolve: settleUpstreamOpened } = Promise.withResolvers<boolean>();
	const upstreamOpenTimer = setTimeout(() => settleUpstreamOpened(false), UPSTREAM_CONNECT_TIMEOUT_MS);
	upstream.addEventListener("open", () => {
		clearTimeout(upstreamOpenTimer);
		settleUpstreamOpened(true);
	});
	upstream.addEventListener("close", () => {
		clearTimeout(upstreamOpenTimer);
		settleUpstreamOpened(false);
	});
	if (!(await upstreamOpened)) {
		activeUpstreams.delete(upstream);
		try {
			upstream.close();
		} catch {
			// never opened
		}
		logger.warn("auth-gateway realtime upstream dial failed", { provider: model.provider, model: model.id, peer });
		return codedErrorResponse(502, "upstream_error", "upstream realtime endpoint refused the connection");
	}

	if (!server.upgrade(req, { data })) {
		try {
			upstream.close(1000);
		} catch {
			// already closing
		}
		return codedErrorResponse(500, "internal_error", "websocket upgrade failed");
	}
	logger.info("auth-gateway realtime session opened", { provider: model.provider, model: model.id, peer });
	return undefined;
}

/**
 * `Bun.serve` websocket handlers for the realtime pipe. `open` flushes the
 * frames the upstream sent while the client handshake completed; `message`
 * relays client frames verbatim; `close` tears down the upstream with the
 * client's code so neither end outlives the other.
 */
export const realtimeWebSocketHandlers: Bun.WebSocketHandler<RealtimeSocketData> = {
	data: {} as RealtimeSocketData,
	open(ws) {
		const data = ws.data;
		data.client = ws;
		if (data.closed) {
			// The upstream died while the client handshake was in flight.
			try {
				ws.close(1001, "upstream closed");
			} catch {
				// already closing
			}
			return;
		}
		data.clientOpen = true;
		for (const frame of data.pendingUpstream) ws.send(frame);
		data.pendingUpstream = [];
	},
	message(ws, message) {
		const data = ws.data;
		if (data.closed) return;
		try {
			data.upstream.send(typeof message === "string" ? message : new Uint8Array(message));
		} catch {
			// upstream is closing; its close event owns the teardown
		}
	},
	close(ws, code, reason) {
		const data = ws.data;
		if (data.closed) return;
		data.closed = true;
		try {
			data.upstream.close(sendableCloseCode(code), reason?.slice(0, 120));
		} catch {
			// upstream already gone
		}
	},
};
