/** Shared inference request identity headers. */

import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import type { CatalogPolicyInputs } from "@oh-my-pi/pi-catalog/types";
import { APP_NAME, APP_URL, CLIENT_IDENTITY } from "@oh-my-pi/pi-utils";
import { STENCIL_CLIENT_HEADER, STREAM_AUTH_PROVIDER } from "@oh-my-pi/pi-wire";
import type { InferenceSessionContext } from "../types";

export {
	applyGatewayHeaders,
	type GatewayHeaderOptions,
	isBifrostGateway,
	matchesGatewayBaseUrl,
	withGatewayRequestHeaders,
} from "@oh-my-pi/pi-catalog/wire/bifrost";

/** Options controlling provider and protocol inference headers. */
export interface InferenceHeaderOptions {
	/**
	 * Credential-bearing provider id. Wire decisions (protocol session
	 * headers, OpenCode attribution) resolve against the declared backend
	 * instead — see {@link providerType}.
	 */
	provider: string;
	baseUrl?: string;
	/**
	 * Declared backend identity for a custom provider (`providerType ?? provider`,
	 * the same target the catalog policy cascade resolves). Carried through so
	 * a credential-bearing custom provider declared as an OpenCode backend
	 * gets that backend's wire headers while auth and registry keep using
	 * {@link provider}.
	 */
	providerType?: string;
	protocol: "anthropic" | "bedrock" | "google" | "ollama" | "openai";
	/**
	 * Resolved model compat; carries the free Zen client-identity opt-in and an
	 * `additive-session-header` sent next to the standard session headers.
	 */
	compat?: object;
	sessionId?: string;
	inferenceSession?: InferenceSessionContext;
	/**
	 * Session the request routes under for prompt-cache affinity
	 * (`resolveCacheAffinitySessionId`: a side request's parent conversation
	 * unless cache retention is off). The affinity headers
	 * (`x-session-affinity`, `X-Session-Id`, `x-opencode-session`) carry it so
	 * the side request lands on the worker holding the parent's prompt cache;
	 * `x-opencode-session-id` keeps {@link sessionId}. {@link inferenceSession}
	 * takes precedence: its fork source, else its id, is what live turns route
	 * under. On Go, {@link cacheAffinity} still takes
	 * precedence for `x-opencode-session`.
	 */
	affinitySessionId?: string;
	/**
	 * Shared prompt-cache affinity key (see {@link resolveOpenCodeGoCacheAffinity}).
	 * Carried only by `x-opencode-session` on the `opencode-go` backend;
	 * conversation provenance and every other backend keep their normal identity.
	 */
	cacheAffinity?: string;
}

function additiveSessionHeader(compat: object | undefined): string | undefined {
	if (!compat || !("additiveSessionHeader" in compat)) return undefined;
	return typeof compat.additiveSessionHeader === "string" ? compat.additiveSessionHeader : undefined;
}

/**
 * Shared prompt-cache affinity for the OpenCode Go backend: on lanes opted
 * into KDL `shared-prompt-cache`, related requests (Task siblings, forks,
 * explicit-key callers) warm and hit the gateway's prefix cache under one
 * shared key, so Go's session header carries that key instead of the
 * conversation id.
 *
 * `promptCacheKey` MUST be an explicit, already retention-gated cache key —
 * never the sessionId-derived fallback. The backend identity is
 * `providerType ?? provider`; catalog policy is the only opt-in authority.
 */
export function resolveOpenCodeGoCacheAffinity(
	model: CatalogPolicyInputs,
	promptCacheKey: string | undefined,
): string | undefined {
	if ((model.providerType ?? model.provider) !== "opencode-go") return undefined;
	// An empty key must never replace a known real conversation header.
	if (!promptCacheKey) return undefined;
	return resolveCatalogPolicy(model).sharedPromptCache === true ? promptCacheKey : undefined;
}

/** Set a header unless the map already contains that field under any casing. */
export function setHeaderIfAbsent(headers: Record<string, string>, name: string, value: string): void {
	const normalizedName = name.toLowerCase();
	for (const existingName in headers) {
		if (existingName.toLowerCase() === normalizedName) return;
	}
	headers[name] = value;
}

/**
 * Label a request with the conversation id under the model's resolved
 * `compat.sessionHeader` (KDL `session-header`). A header the caller or config
 * already set wins; without a conversation id nothing is sent.
 */
export function applySessionHeader(
	headers: Record<string, string> | Headers,
	compat: object | undefined,
	sessionId: string | undefined,
): void {
	const name = compat && "sessionHeader" in compat ? compat.sessionHeader : undefined;
	if (typeof name !== "string" || !sessionId) return;
	if (headers instanceof Headers) {
		if (!headers.has(name)) headers.set(name, sessionId);
		return;
	}
	setHeaderIfAbsent(headers, name, sessionId);
}

/** Replace a field case-insensitively, retaining only the winning spelling. */
export function setHeader(headers: Record<string, string>, name: string, value: string): void {
	const normalizedName = name.toLowerCase();
	for (const existingName in headers) {
		if (existingName.toLowerCase() !== normalizedName) continue;
		if (existingName === name && headers[existingName] === value) return;
		delete headers[existingName];
	}
	headers[name] = value;
}

/** Apply OpenCode's common chat identity, retaining explicit provider/configured fingerprints. */
export function applyInferenceHeaders(headers: Record<string, string>, options: InferenceHeaderOptions): void {
	// Wire identity: what the endpoint is, not which credential reaches it.
	// A custom provider declaring `providerType` is that backend on the wire
	// while its provider id stays authoritative for auth and the registry.
	const backend = options.providerType ?? options.provider;
	if (backend === "vercel-ai-gateway") {
		// Vercel AI Gateway app attribution; caller/config headers take precedence.
		setHeaderIfAbsent(headers, "http-referer", APP_URL);
		setHeaderIfAbsent(headers, "x-title", APP_NAME);
	}
	if (options.provider === STREAM_AUTH_PROVIDER) {
		// Stencil Cloud attributes usage per client; the session id rides the generic `x-session-id` below.
		setHeaderIfAbsent(headers, STENCIL_CLIENT_HEADER, CLIENT_IDENTITY);
	}

	setHeaderIfAbsent(headers, "User-Agent", CLIENT_IDENTITY);
	setHeaderIfAbsent(headers, "x-opencode-client", "omp");
	setHeaderIfAbsent(headers, "Accept", "*/*");
	const session = options.inferenceSession;
	if (session?.projectId) setHeaderIfAbsent(headers, "x-opencode-project", session.projectId);
	const sessionId = session?.id ?? options.sessionId;
	// Explicit Go cache affinity can exist without a conversation id, but must
	// never become conversation or parent provenance.
	const cacheAffinity = backend === "opencode-go" ? options.cacheAffinity : undefined;
	if (!sessionId && !cacheAffinity) return;

	// The conversation decides the route: a side request names the same session as the
	// live turns it replays, not the provider id, which differs in a fork or after `/fresh`.
	// `affinitySessionId` routes the requests that carry no conversation context.
	const affinity = session?.forkSessionId ?? session?.id ?? options.affinitySessionId ?? sessionId;
	if (sessionId) setHeaderIfAbsent(headers, "x-opencode-session-id", sessionId);
	if (session?.parentId) {
		setHeaderIfAbsent(headers, "x-opencode-parent-session-id", session.parentId);
		setHeaderIfAbsent(headers, "x-parent-session-id", session.parentId);
	}
	if (sessionId) {
		// e.g. Copilot's `/v1/messages` answers `msg_blocked` without `X-Client-Session-Id` (#20678).
		const additive = additiveSessionHeader(options.compat);
		if (additive) setHeaderIfAbsent(headers, additive, sessionId);
	}
	if (affinity) {
		setHeaderIfAbsent(headers, "x-session-affinity", affinity);
		setHeaderIfAbsent(headers, "X-Session-Id", affinity);
	}
	const openCodeSession = cacheAffinity ?? affinity;
	if (openCodeSession) setHeaderIfAbsent(headers, "x-opencode-session", openCodeSession);
}

function isHeaderRecord(headers: RequestInit["headers"]): headers is Record<string, string> {
	return headers !== undefined && !(headers instanceof Headers) && !Array.isArray(headers);
}

/**
 * Return `init` with omp's process-wide User-Agent default applied.
 * Any explicit header, including Anthropic and Codex OAuth fingerprints,
 * remains authoritative. Called per request by `transportFetch`.
 *
 * Plain-object headers stay plain objects: custom `fetch` implementations
 * (proxies, tests) index `init.headers` by name and must not be handed a
 * `Headers` instance instead.
 */
export function withInferenceUserAgent(
	input: string | URL | Request,
	init: RequestInit | undefined,
): RequestInit | undefined {
	const sourceHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
	if (isHeaderRecord(sourceHeaders)) {
		for (const name in sourceHeaders) {
			if (name.toLowerCase() === "user-agent" && Object.hasOwn(sourceHeaders, name)) return init;
		}
		return { ...init, headers: { ...sourceHeaders, "User-Agent": CLIENT_IDENTITY } };
	}
	const headers = new Headers(sourceHeaders);
	if (headers.has("User-Agent")) return init;
	headers.set("User-Agent", CLIENT_IDENTITY);
	return { ...init, headers };
}
