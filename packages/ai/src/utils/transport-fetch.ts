import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { stencilCloudTunnelUrl } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils";
import type * as CoworkFetchModule from "../providers/cowork-fetch";
import {
	type GatewayHeaderOptions,
	isBifrostGateway,
	withGatewayRequestHeaders,
	withInferenceUserAgent,
} from "../providers/inference-headers";
import { piNativeTunnelUrl } from "../providers/pi-native-client";
import type { Api, AssistantMessage, FetchImpl, Model, StreamOptions } from "../types";
import { AssistantMessageEventStream } from "./event-stream";
import { getProxyForProvider, withProxyInit } from "./proxy";
import { createFetchRequestDebugSession, isRequestDebugEnabled } from "./request-debug";
import type * as TunnelFetchModule from "./tunnel-fetch";

// Lazy loader: keeps cowork-fetch (node:https, internal:http, node:tls, node:zlib)
// off CLI startup until an Anthropic Messages request actually runs.
let coworkFetchPromise: Promise<typeof CoworkFetchModule.coworkFetch> | undefined;
const lazyCoworkFetch: FetchImpl = async (input, init) => {
	coworkFetchPromise ??= import("../providers/cowork-fetch").then(m => m.coworkFetch);
	const fn = await coworkFetchPromise;
	return fn(input, init);
};

// Lazy loader: the delta tunnel brings node:zlib and the WebSocket channel, which only an
// opted-in request needs.
let tunnelFetchPromise: Promise<typeof TunnelFetchModule.tunnelFetch> | undefined;
function lazyTunnelFetch(direct: FetchImpl, target: TunnelFetchModule.TunnelFetchTarget): FetchImpl {
	let tunneled: FetchImpl | undefined;
	const fetch: FetchImpl = async (input, init) => {
		if (!tunneled) {
			tunnelFetchPromise ??= import("./tunnel-fetch").then(m => m.tunnelFetch);
			tunneled = (await tunnelFetchPromise)(direct, target);
		}
		return tunneled(input, init);
	};
	if (direct.preconnect) fetch.preconnect = direct.preconnect;
	return fetch;
}

/**
 * The delta tunnel `model`'s inference POSTs may ride: the `omp auth-gateway` a pi-native provider
 * streams through, or Stencil Cloud for a provider whose catalog rule marks one; else none.
 */
function deltaTunnelUrl(model: Model<Api>): string | undefined {
	if (model.transport === "pi-native") return piNativeTunnelUrl(model);
	return resolveCatalogPolicy(model).supportsDeltaTunnel === true ? stencilCloudTunnelUrl(model.baseUrl) : undefined;
}

/** Stamped on a fetch already built by {@link transportFetch}. */
const TRANSPORT_FETCH = Symbol("omp.transportFetch");

interface GatewayRequestJournal {
	requestId?: string;
	responseRequestId?: string;
	requestIds: string[];
}

type RequestContext = Pick<StreamOptions, "sessionId" | "inferenceSession" | "requestPurpose">;
type TransportFetch = FetchImpl & {
	[TRANSPORT_FETCH]?: {
		key: string;
		/** The untunneled fetch under every wrapper: a rebuild for another request context starts from it. */
		direct: FetchImpl;
		journal?: GatewayRequestJournal;
		beforeDispatch?: () => void;
		deltaTunnel?: { sessionId?: string };
	};
};

/**
 * The one fetch every inference request goes through. Per call it applies, in
 * order: the inference User-Agent default, `NODE_EXTRA_CA_CERTS`, the
 * proxy, and `PI_REQ_DEBUG` request/response recording — then
 * calls the configured transport exactly once.
 *
 * A request whose signal already aborted is refused with the signal's reason,
 * as `fetch` refuses it, before `beforeDispatch` and without calling
 * `fetchImpl`. `beforeDispatch` runs for every other HTTP attempt, including
 * retries, before dispatch bookkeeping; a thrown refusal prevents that attempt.
 * A rebuild for another request context keeps the previous layer's `beforeDispatch`
 * and delta-tunnel request.
 *
 * `deltaTunnel` (the request's `deltaTunnel` option, with its session id) sends
 * the provider's inference POSTs through its WebSocket delta tunnel when it has
 * one ({@link deltaTunnelUrl}); without it no socket is ever opened.
 *
 * Idempotent: the built fetch is stamped and returned as-is on later passes.
 * `streamSimple` re-enters `stream`, and `streamSimpleRequest` re-enters itself
 * on auth retries, so without the stamp each entry point would add another
 * layer (three PI_REQ_DEBUG dumps for one request).
 */
export function transportFetch(
	model: Model<Api>,
	fetchImpl: FetchImpl | undefined,
	context?: RequestContext,
	beforeDispatch?: () => void,
	deltaTunnel?: { sessionId?: string },
): FetchImpl {
	const given = fetchImpl as TransportFetch | undefined;
	const previous = given?.[TRANSPORT_FETCH];
	const session = context?.inferenceSession;
	const key = `${model.provider}\u0000${model.baseUrl}\u0000${model.providerType ?? ""}\u0000${model.gateway ?? ""}\u0000${context?.sessionId ?? ""}\u0000${session?.id ?? ""}\u0000${session?.parentId ?? ""}\u0000${session?.projectId ?? ""}\u0000${session?.agent ?? ""}\u0000${context?.requestPurpose ?? session?.purpose ?? ""}`;
	const dispatchGate = beforeDispatch ?? previous?.beforeDispatch;
	if (previous?.key === key && previous.beforeDispatch === dispatchGate) return given!;
	// Re-entries (`streamSimple` -> `stream`) do not repeat the request's `deltaTunnel` option.
	const tunnel = deltaTunnel ?? previous?.deltaTunnel;
	// A fallback rebuilds from the raw fetch: the previous provider's correlation, proxy wrapper and tunnel route stay behind.
	const direct: FetchImpl =
		previous?.direct ??
		given ??
		(model.provider === "anthropic" && model.api === "anthropic-messages" ? lazyCoworkFetch : globalThis.fetch);
	const proxyUrl = getProxyForProvider(model.provider);
	const gatewayOptions: GatewayHeaderOptions = { ...model, ...context };
	const journal: GatewayRequestJournal | undefined = isBifrostGateway(gatewayOptions) ? { requestIds: [] } : undefined;
	// Cowork uses node:https, which does not read the standard proxy variables.
	const proxyFallback = direct === lazyCoworkFetch ? "standard" : undefined;
	// The tunnel sits below the debug recorder: PI_REQ_DEBUG still sees whole requests and responses.
	const tunnelUrl = tunnel ? deltaTunnelUrl(model) : undefined;
	const base =
		tunnel && tunnelUrl
			? lazyTunnelFetch(direct, {
					url: tunnelUrl,
					sessionId: tunnel.sessionId,
					lane: model.transport === "pi-native" ? model.provider : undefined,
				})
			: direct;

	const fetch: TransportFetch = async (input, init) => {
		// A wrapper above the transport (body compression) can still be preparing
		// when the caller aborts; a fetch that ignores the signal would send anyway.
		const signal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
		signal?.throwIfAborted();
		dispatchGate?.();
		if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") {
			recordDispatchOrigin(model, input);
		}
		init = withInferenceUserAgent(input, init);
		const beforeGateway = init;
		init = withGatewayRequestHeaders(input, init, gatewayOptions);
		const requestId =
			init !== beforeGateway ? (new Headers(init?.headers).get("x-request-id") ?? undefined) : undefined;
		if (journal) {
			journal.requestId = requestId;
			if (requestId && journal.requestIds.length < 128) journal.requestIds.push(requestId);
		}
		const extraCa = resolveExtraCa();
		if (extraCa) init = withExtraCaInit(init, extraCa);
		if (proxyUrl || proxyFallback) init = withProxyInit(input, init, proxyUrl, proxyFallback);
		const debug = isRequestDebugEnabled() ? await createFetchRequestDebugSession(input, init) : undefined;
		const response = await base(input, init);
		if (response.ok && journal) journal.responseRequestId = requestId;
		return debug ? debug.wrapResponse(response) : response;
	};
	if (base.preconnect) fetch.preconnect = base.preconnect;
	fetch[TRANSPORT_FETCH] = { key, direct, journal, beforeDispatch: dispatchGate, deltaTunnel: tunnel };
	return fetch;
}

const dispatchOrigins = new Map<string, string>();
const DISPATCH_ORIGIN_CACHE_MAX = 1024;

function dispatchKey(model: Model<Api>): string {
	return `${model.provider}\u0000${model.baseUrl}`;
}

function recordDispatchOrigin(model: Model<Api>, input: string | URL | Request): void {
	let origin: string;
	try {
		origin = new URL(input instanceof Request ? input.url : input).origin;
	} catch {
		return;
	}
	const key = dispatchKey(model);
	if (dispatchOrigins.get(key) === origin) return;
	if (dispatchOrigins.size >= DISPATCH_ORIGIN_CACHE_MAX) dispatchOrigins.clear();
	dispatchOrigins.set(key, origin);
}

/**
 * Origin of the last inference request {@link model} actually sent, after
 * every dispatch-time rewrite (credential endpoints, env overrides, regional
 * hosts); `undefined` before its first request.
 */
export function lastDispatchOrigin(model: Model<Api>): string | undefined {
	return dispatchOrigins.get(dispatchKey(model));
}

/** Test hook: forgets every recorded dispatch origin. */
export function resetDispatchOriginsForTesting(): void {
	dispatchOrigins.clear();
}

/** Options-bag form of {@link transportFetch}; returns `options` untouched when its fetch is already built. */
export function withTransportFetch<
	T extends { fetch?: FetchImpl; deltaTunnel?: boolean; sessionId?: string } & RequestContext,
>(model: Model<Api>, options: T): T {
	const fetch = transportFetch(
		model,
		options.fetch,
		options,
		undefined,
		options.deltaTunnel === true ? { sessionId: options.sessionId } : undefined,
	);
	return fetch === options.fetch ? options : { ...options, fetch };
}

/** Journal the request that produced the terminal event before consumers persist it. */
export function withGatewayRequestJournal(
	inner: AssistantMessageEventStream,
	fetch: FetchImpl | undefined,
): AssistantMessageEventStream {
	const journal = (fetch as TransportFetch | undefined)?.[TRANSPORT_FETCH]?.journal;
	if (!journal) return inner;
	const outer = new AssistantMessageEventStream();
	outer.forwardLocalWorkFrom(inner);
	const record = (message: AssistantMessage): void => {
		const requestId =
			message.stopReason === "error" || message.stopReason === "aborted"
				? journal.requestId
				: (journal.responseRequestId ?? journal.requestId);
		if (!requestId) return;
		message.gatewayRequestId = requestId;
		message.gatewayRequestIds = [...journal.requestIds];
	};
	void (async () => {
		try {
			for await (const event of inner) {
				if (event.type === "done") record(event.message);
				else if (event.type === "error") record(event.error);
				outer.push(event);
				if (outer.done) return;
			}
			const result = await inner.result();
			record(result);
			outer.end(result);
		} catch (error) {
			outer.fail(error);
		} finally {
			outer.forwardLocalWorkFrom(undefined);
		}
	})();
	return outer;
}
