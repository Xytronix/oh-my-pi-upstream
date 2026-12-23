/**
 * HTTP discovery protocols for configured and implicit providers — ollama,
 * llama.cpp, lm-studio, openai-models-list, and new-api/one-api-style proxies.
 * `ModelRegistry` owns the orchestration (status, state, caching) and calls
 * `discoverModelsByProviderType` with a `DiscoveryContext`; built-in provider
 * discovery lives in pi-catalog's provider-models.
 */
import { type ApiKey, withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import { classifyNetworkCause } from "@oh-my-pi/pi-ai/error";
import { getAppleFoundationModelsAvailability } from "@oh-my-pi/pi-ai/providers/apple-foundation-models";
import { isBifrostGateway, withGatewayRequestHeaders } from "@oh-my-pi/pi-ai/providers/inference-headers";
import type { Api, FetchImpl, Model, RemoteCompactionConfig } from "@oh-my-pi/pi-ai/types";
import { buildDiscoveredModel, buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { AmbiguousIdentityError } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { isDocumentedJevModel } from "@oh-my-pi/pi-catalog/discovery/typesafe";
import {
	getBundledModelReferenceIndex,
	inheritReferenceThinking,
	resolveModelReference,
	stripBracketedModelIdAffixes,
} from "@oh-my-pi/pi-catalog/identity";
import {
	discoveryReasoningEffortSupport,
	enrichDiscoveryCatalogMetadata,
	fetchLiteLLMRichModels,
	fetchLmStudioNativeModelMetadata,
	fetchOpenRouterChatModels,
	isDirectOpenAIResponsesDiscoveryId,
	isSelectableLiteLLMModelMode,
	mergeDiscoveryCatalogMetadata,
	readDiscoveryCatalogMetadata,
	OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW,
	OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS,
	projectDiscoveredOpenAIProReasoningAliases,
	OPENROUTER_BASE_URL,
	resolveLiteLLMApi,
} from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import {
	type AdvertisedReasoning,
	withAdvertisedEfforts,
} from "@oh-my-pi/pi-catalog/provider-models/advertised-reasoning";
import {
	type KindApiKind,
	type ModelKind,
	type ModelSpec,
	type OpenAICompat,
	type ThinkingConfig,
	runnerApiKind,
} from "@oh-my-pi/pi-catalog/types";
import {
	isRealtimeVoiceRow,
	wirePricingToModelCost,
	wireRowToPublishedMetadata,
} from "@oh-my-pi/pi-catalog/wire/models-list";
import { Effort, STANDARD_EFFORTS, type StandardEffort } from "@oh-my-pi/pi-catalog/effort";
import { ollamaJudgeSpec } from "@oh-my-pi/pi-catalog/provider-models/ollama";
import { parseServiceTierIds } from "@oh-my-pi/pi-catalog/utils";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { ProviderDiscovery } from "./models-config-schema";
import { resolveProviderEndpointType } from "./provider-endpoint-type";

// Default cap on `max_tokens` for auto-discovered models that do not advertise
// their own output limit (OpenAI-models-list, Ollama, llama.cpp, new-api/
// one-api proxies). 32K matches the upper end of what mainstream
// OpenAI-compatible providers (DeepSeek, MiMo, OpenRouter, etc.) actually
// accept and keeps `min(contextWindow, …)` honoring smaller local windows.
// Conservative caps below this caused providers to drop the connection
// mid-stream when models hit the cap on legitimate large tool calls (see
// issue #1528: `write` payloads >~5KB on deepseek-v4-pro surfaced as
// "socket connection was closed unexpectedly").

export const DISCOVERY_DEFAULT_CONTEXT_WINDOW = OPENAI_COMPAT_DISCOVERY_DEFAULT_CONTEXT_WINDOW;
export const DISCOVERY_DEFAULT_MAX_TOKENS = OPENAI_COMPAT_DISCOVERY_DEFAULT_MAX_TOKENS;

/**
 * A discovery HTTP failure carrying the response status as a structured field
 * so callers can classify auth rejections (401/403) without parsing messages.
 * The message format is load-bearing: the model hub matches
 * `HTTP <status> from <url>` for its 404 baseUrl hint, and auth-retry
 * classification matches on the same text.
 */
export class DiscoveryHttpError extends Error {
	readonly status: number;

	constructor(status: number, url: string) {
		super(`HTTP ${status} from ${url}`);
		this.name = "DiscoveryHttpError";
		this.status = status;
	}
}

/** A local roster request did not reach an HTTP response. */
export class DiscoveryEndpointUnavailableError extends Error {
	constructor(cause: unknown) {
		super(cause instanceof Error ? cause.message : String(cause), { cause });
		this.name = "DiscoveryEndpointUnavailableError";
	}
}

/**
 * True when a discovery failure is an HTTP 401/403 auth rejection — the
 * endpoint answered (so it is reachable) but refused the request's credentials
 * (or lack of them). Callers surface these as an `unauthenticated` provider
 * discovery state instead of a generic `unavailable`, so a credential problem
 * never masquerades as a dead endpoint (issue #12281).
 */
export function isDiscoveryAuthRejection(error: unknown): boolean {
	return error instanceof DiscoveryHttpError && (error.status === 401 || error.status === 403);
}

/**
 * Run `fn` with a hard deadline while also signalling cooperative transports
 * to abort. The independent rejection keeps discovery bounded when a runtime
 * leaves its fetch promise pending after `AbortSignal.abort()` (observed with
 * Windows localhost probes).
 *
 * The backing timer is cleared as soon as `fn` settles, unlike
 * `AbortSignal.timeout()`, whose delayed reason previously crashed Bun's
 * concurrent GC during an unrelated allocation.
 */
async function withTimeoutSignal<T>(timeoutMs: number, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
	const controller = new AbortController();
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => {
		const error = new DOMException("The operation timed out.", "TimeoutError");
		controller.abort(error);
		timeout.reject(error);
	}, timeoutMs);
	try {
		return await Promise.race([fn(controller.signal), timeout.promise]);
	} finally {
		clearTimeout(timer);
	}
}

/** Generous discovery budget for a non-loopback (remote / LAN) inference host. */
const REMOTE_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Pick a discovery-probe timeout for a local-engine base URL.
 *
 * The implicit `127.0.0.1` default probe keeps a tight `loopbackMs` cap so a
 * busy or foreign service on the default port never stalls startup. But that
 * cap is far too short for a host reached over the network: a user who points
 * `LLAMA_CPP_BASE_URL` / `OLLAMA_BASE_URL` / `OLLAMA_HOST` at a remote or LAN
 * machine has real round-trip latency, and a 250ms cap made that server look
 * empty (issue #7087). Anything that is not strictly loopback therefore gets
 * {@link REMOTE_DISCOVERY_TIMEOUT_MS}.
 */
export function discoveryProbeTimeoutMs(baseUrl: string, loopbackMs: number, customTimeoutMs?: number): number {
	if (typeof customTimeoutMs === "number" && customTimeoutMs > 0 && Number.isFinite(customTimeoutMs)) {
		return customTimeoutMs;
	}
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname;
	} catch {
		return loopbackMs;
	}
	hostname = hostname.replace(/^\[/, "").replace(/\]$/, "");
	const isLoopback =
		hostname === "localhost" || hostname === "0.0.0.0" || hostname === "::1" || hostname.startsWith("127.");
	return isLoopback ? loopbackMs : REMOTE_DISCOVERY_TIMEOUT_MS;
}

const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434";
const OLLAMA_HOST_DEFAULT_PORT = "11434";

function normalizeOllamaHostEnv(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	if (!trimmed) return undefined;
	const candidate = trimmed.includes("://")
		? trimmed
		: trimmed.startsWith("//")
			? `http:${trimmed}`
			: trimmed.startsWith(":")
				? `http://127.0.0.1${trimmed}`
				: `http://${trimmed}`;
	try {
		const parsed = new URL(candidate);
		if (!parsed.hostname || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
			return undefined;
		}
		if (!parsed.port && parsed.protocol === "http:") {
			parsed.port = OLLAMA_HOST_DEFAULT_PORT;
		}
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return undefined;
	}
}

export function getImplicitOllamaBaseUrl(): string {
	const baseUrl = Bun.env.OLLAMA_BASE_URL?.trim();
	return baseUrl || normalizeOllamaHostEnv(Bun.env.OLLAMA_HOST) || DEFAULT_OLLAMA_BASE_URL;
}

export function getOllamaContextLengthOverride(): number | undefined {
	const value = Bun.env.OLLAMA_CONTEXT_LENGTH?.trim();
	if (!value) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

// Anthropic-safe variant of the discovery cap. The Anthropic stream converter
// in `packages/ai/src/providers/anthropic.ts` derives the request limit as
// `(model.maxTokens / 3) | 0`, so the 32K default would surface as 10,922
// requested output tokens — above the 8,192 hard cap on classic Claude 3.x
// Sonnet/Haiku/Opus endpoints. Discovered models routed through
// `anthropic-messages` (proxy `supported_endpoint_types: ["anthropic"]` or a
// custom provider with `api: anthropic-messages` + openai-models-list
// discovery) fall back to this conservative value.
const DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC = 8_192;

/** Routes discovered-model `maxTokens` defaults around Anthropic's 3× output divisor. */
export function discoveryDefaultMaxTokens(api: Api | undefined): number {
	return api === "anthropic-messages" ? DISCOVERY_DEFAULT_MAX_TOKENS_ANTHROPIC : DISCOVERY_DEFAULT_MAX_TOKENS;
}

export interface DiscoveryProviderConfig {
	provider: string;
	api: Api;
	baseUrl?: string;
	providerType?: string;
	gateway?: "bifrost";
	headers?: Record<string, string>;
	compat?: ModelSpec<Api>["compat"];
	remoteCompaction?: RemoteCompactionConfig<Api>;
	discovery: ProviderDiscovery;
	/** Explicit endpoint type; otherwise `discovery.type` may imply one. */
	type?: string;
	optional?: boolean;
	/**
	 * Extra roots probed in order when `baseUrl` yields no usable roster.
	 * Only the implicit llama.cpp provider sets this, so both its legacy (8080)
	 * and current (9931) default ports are discovered.
	 */
	fallbackBaseUrls?: string[];
}

/** Registry-provided capabilities the protocol probes need; never the registry itself. */
export interface DiscoveryContext {
	/** Injected fetch implementation (tests stub this). */
	fetch: FetchImpl;
	/**
	 * Resolve a provider's bearer credential for `Authorization: Bearer …`.
	 * Returns undefined when no key is stored or it is a local/no-auth
	 * sentinel; otherwise an {@link ApiKey} whose resolver participates in the
	 * central force-refresh/rotate auth-retry policy on 401/usage-limit.
	 * The bearer authenticates only the discovery request: discovered models
	 * carry just the provider's configured headers, since the model cache
	 * never persists header values and drops rows that had them.
	 */
	getBearerApiKeyResolver(provider: string): Promise<ApiKey | undefined>;
}

function gatewayDiscoveryContext(
	ctx: DiscoveryContext,
	route: Pick<Model<Api>, "provider" | "providerType" | "gateway"> & { baseUrl?: string },
): DiscoveryContext {
	if (!isBifrostGateway(route)) return ctx;
	const options = {
		provider: route.provider,
		providerType: route.providerType,
		gateway: route.gateway,
		baseUrl: route.baseUrl,
		requestPurpose: "discovery",
	};
	return {
		...ctx,
		fetch: (input, init) => ctx.fetch(input, withGatewayRequestHeaders(input, init, options)),
	};
}

/**
 * Run a discovery `attempt` with `baseHeaders` plus `apiKey` as a bearer (re-resolved by the shared auth-retry policy
 * on auth failures), or with `baseHeaders` alone when the provider has no key.
 */
async function withBearerKey<T>(
	apiKey: ApiKey | undefined,
	baseHeaders: Record<string, string>,
	attempt: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
	return apiKey
		? await withAuth(apiKey, key => attempt({ ...baseHeaders, Authorization: `Bearer ${key}` }))
		: await attempt(baseHeaders);
}

/** GET `url` as JSON for a discovery probe, throwing {@link DiscoveryHttpError} on a non-2xx status. */
async function fetchDiscoveryJson(
	ctx: DiscoveryContext,
	url: string,
	headers: Record<string, string>,
	signal: AbortSignal,
): Promise<unknown> {
	return readDiscoveryJson(await ctx.fetch(url, { headers, signal }), url);
}

async function readDiscoveryJson(response: Response, url: string): Promise<unknown> {
	if (!response.ok) {
		throw new DiscoveryHttpError(response.status, url);
	}
	return await response.json();
}

/** Only a transport failure before response headers can mean an absent local server. */
async function fetchLocalDiscoveryJson(
	ctx: DiscoveryContext,
	url: string,
	headers: Record<string, string>,
	timeoutMs: number,
): Promise<unknown> {
	let answered = false;
	try {
		return await withTimeoutSignal(timeoutMs, async signal => {
			const response = await ctx.fetch(url, { headers, signal });
			answered = true;
			return readDiscoveryJson(response, url);
		});
	} catch (error) {
		if (!answered) {
			const network = classifyNetworkCause(error);
			if ((network && network.kind !== "tls") || (error instanceof DOMException && error.name === "TimeoutError")) {
				throw new DiscoveryEndpointUnavailableError(error);
			}
		}
		throw error;
	}
}

function requireLocalRoster(payload: unknown, key: "data" | "models", url: string): unknown[] {
	if (!isRecord(payload) || !Array.isArray(payload[key])) {
		throw new Error(`Invalid model list from ${url}: expected a ${key} array`);
	}
	return payload[key];
}

type OllamaDiscoveredModelMetadata = {
	reasoning?: boolean;
	/** `/api/show` `tools` capability; `undefined` when the server reports no capabilities. */
	supportsTools?: boolean;
	/** `/api/show` `decision` capability: answers only on System One and rejects chat. */
	decision?: boolean;
	input: ("text" | "image" | "audio")[];
	contextWindow?: number;
};

type LlamaCppDiscoveredServerMetadata = {
	contextWindow?: number;
	input?: ("text" | "image")[];
	maxTokens?: "contextWindow";
};

type DiscoveredModelRuntimeMetadata = {
	contextWindow?: number;
	maxTokens?: number;
	input?: ("text" | "image")[];
};

type LlamaCppModelListEntry = {
	id: string;
	decision: boolean;
	input?: ("text" | "image")[];
	runtimeContextWindow?: number;
	/**
	 * `--ctx-size` extracted from the entry's `status.args` (rendered CLI arg
	 * vector) or `status.preset` INI. Populated for llama-server router-mode
	 * presets so unloaded models surface the user's configured window instead
	 * of falling through to the 128K default — the router-level `/props`
	 * reports a dummy `n_ctx: 0` and `meta.n_ctx` is only merged in after a
	 * child instance loads (issue #4190).
	 */
	configuredContextWindow?: number;
	trainingContextWindow?: number;
};

function toPositiveNumberOrUndefined(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed) && parsed > 0) {
			return parsed;
		}
	}
	return undefined;
}

/** Positive safe-integer token count from a discovery payload field, else undefined. */
function toTokenLimitOrUndefined(value: unknown): number | undefined {
	const parsed = toPositiveNumberOrUndefined(value);
	return parsed !== undefined && Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * Context window a gateway implies by publishing both halves of its token
 * budget (`limits.max_input_tokens` + `limits.max_output_tokens`). Either half
 * alone is not a window, and a sum outside the safe-integer range is rejected
 * so a malformed row cannot overflow into a bogus context.
 */
function nestedLimitsContextWindow(limits: Record<string, unknown> | undefined): number | undefined {
	const maxInputTokens = toTokenLimitOrUndefined(limits?.max_input_tokens);
	const maxOutputTokens = toTokenLimitOrUndefined(limits?.max_output_tokens);
	if (maxInputTokens === undefined || maxOutputTokens === undefined) return undefined;
	const total = maxInputTokens + maxOutputTokens;
	return Number.isSafeInteger(total) ? total : undefined;
}

/**
 * Output cap a `/v1/models` row advertises. Gateways spell it nested
 * (`limits.max_output_tokens`), flat (`max_output_tokens`, OpenRouter-style
 * `max_completion_tokens`, generic `max_tokens` (#13062)), or under
 * OpenRouter's `top_provider.max_completion_tokens` (ModelRelay and other
 * OpenRouter-shaped catalogs). Each spelling is validated on its own so a
 * malformed one never masks a usable sibling. A `/v1/models` row declares what
 * the endpoint accepts, so `max_tokens` here is a cap — unlike llama.cpp, whose
 * positive `max_tokens` is only a per-request default.
 */
function advertisedOutputTokenLimit(
	item: {
		max_output_tokens?: unknown;
		max_completion_tokens?: unknown;
		max_tokens?: unknown;
		top_provider?: unknown;
	},
	limits: Record<string, unknown> | undefined,
): number | undefined {
	const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
	return (
		toTokenLimitOrUndefined(limits?.max_output_tokens) ??
		toTokenLimitOrUndefined(item.max_output_tokens) ??
		toTokenLimitOrUndefined(item.max_completion_tokens) ??
		toTokenLimitOrUndefined(topProvider?.max_completion_tokens) ??
		toTokenLimitOrUndefined(item.max_tokens)
	);
}

function isLlamaCppUnlimitedSentinel(value: unknown): boolean {
	if (typeof value === "number") {
		return value === -1;
	}
	if (typeof value === "string" && value.trim()) {
		return Number(value) === -1;
	}
	return false;
}

/**
 * llama.cpp `/props.default_generation_settings.params.{max_tokens,n_predict}`
 * are per-request defaults the server applies when a client omits the field —
 * clients can still raise them per call. Positive values therefore are NOT
 * hard model caps; only the `-1` unlimited sentinel reliably tells us the
 * server bounds generation by the runtime context window. Anything else
 * leaves the discovery default in place.
 */
function extractLlamaCppMaxTokens(payload: Record<string, unknown>): "contextWindow" | undefined {
	const generationSettings = payload.default_generation_settings;
	const params = isRecord(generationSettings) ? generationSettings.params : undefined;
	const candidates = [
		isRecord(params) ? params.max_tokens : undefined,
		isRecord(params) ? params.n_predict : undefined,
		isRecord(generationSettings) ? generationSettings.max_tokens : undefined,
		isRecord(generationSettings) ? generationSettings.n_predict : undefined,
		payload.max_tokens,
		payload.n_predict,
	];
	return candidates.some(isLlamaCppUnlimitedSentinel) ? "contextWindow" : undefined;
}

function resolveLlamaCppMaxTokens(contextWindow: number, maxTokens: "contextWindow" | undefined): number {
	return maxTokens === "contextWindow"
		? contextWindow
		: Math.min(contextWindow, maxTokens ?? DISCOVERY_DEFAULT_MAX_TOKENS);
}

function extractOllamaRuntimeContextWindow(payload: Record<string, unknown>): number | undefined {
	const parameters = payload.parameters;
	if (typeof parameters !== "string") {
		return undefined;
	}
	const match = parameters.match(/(?:^|\n)\s*num_ctx\s+(\d+)\s*(?:$|\n)/m);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractOllamaContextWindow(payload: Record<string, unknown>): number | undefined {
	const runtimeContextWindow = extractOllamaRuntimeContextWindow(payload);
	if (runtimeContextWindow !== undefined) {
		return runtimeContextWindow;
	}

	const modelInfo = payload.model_info;
	if (isRecord(modelInfo)) {
		for (const [key, value] of Object.entries(modelInfo)) {
			if (key === "context_length" || key.endsWith(".context_length")) {
				const contextWindow = toPositiveNumberOrUndefined(value);
				if (contextWindow !== undefined) {
					return contextWindow;
				}
			}
		}
	}

	return undefined;
}

function extractLlamaCppContextWindow(payload: Record<string, unknown>): number | undefined {
	const generationSettings = payload.default_generation_settings;
	if (isRecord(generationSettings)) {
		const contextWindow = toPositiveNumberOrUndefined(generationSettings.n_ctx);
		if (contextWindow !== undefined) {
			return contextWindow;
		}
	}
	return toPositiveNumberOrUndefined(payload.n_ctx);
}

function extractLlamaCppModelContextWindows(
	item: Record<string, unknown>,
): Pick<LlamaCppModelListEntry, "runtimeContextWindow" | "trainingContextWindow"> {
	const meta = item.meta;
	if (!isRecord(meta)) {
		return {};
	}
	return {
		runtimeContextWindow: toPositiveNumberOrUndefined(meta.n_ctx),
		trainingContextWindow: toPositiveNumberOrUndefined(meta.n_ctx_train),
	};
}

function extractLlamaCppModelInputCapabilities(
	architecture: Record<string, unknown> | undefined,
): ("text" | "image")[] | undefined {
	if (!Array.isArray(architecture?.input_modalities)) {
		return undefined;
	}
	const modalities = new Set<string>();
	for (const modality of architecture.input_modalities) {
		if (typeof modality === "string") {
			modalities.add(modality.toLowerCase());
		}
	}
	return modalities.has("image") ? ["text", "image"] : ["text"];
}

function parseLlamaCppModelList(payload: unknown): LlamaCppModelListEntry[] {
	if (!Array.isArray(payload)) {
		return [];
	}
	return payload.flatMap(item => {
		if (!isRecord(item) || typeof item.id !== "string" || !item.id) {
			return [];
		}
		const architecture = isRecord(item.architecture) ? item.architecture : undefined;
		return [
			{
				id: item.id,
				decision:
					Array.isArray(architecture?.output_modalities) && architecture.output_modalities.includes("decisions"),
				input: extractLlamaCppModelInputCapabilities(architecture),
				...extractLlamaCppModelContextWindows(item),
				configuredContextWindow: extractLlamaCppConfiguredContextWindow(item),
			},
		];
	});
}

// llama-server's `to_args()` renders the long form `--ctx-size` (never `-c`),
// but tolerate the short form and the embedded `--flag=value` shape so a
// hand-rolled forwarder cannot silently downgrade the discovered window.
const LLAMA_CPP_CTX_SIZE_FLAGS = new Set(["--ctx-size", "-c"]);

function extractLlamaCppCtxSizeFromArgs(value: unknown): number | undefined {
	if (!Array.isArray(value)) {
		return undefined;
	}
	for (let i = 0; i < value.length; i++) {
		const raw = value[i];
		if (typeof raw !== "string") continue;
		const eq = raw.indexOf("=");
		const flag = eq >= 0 ? raw.slice(0, eq) : raw;
		if (!LLAMA_CPP_CTX_SIZE_FLAGS.has(flag)) continue;
		const rawValue = eq >= 0 ? raw.slice(eq + 1) : value[i + 1];
		const parsed = toPositiveNumberOrUndefined(rawValue);
		if (parsed !== undefined) return parsed;
	}
	return undefined;
}

// `common_preset::to_ini()` emits one option per line as `<long-arg-without-dashes> = <value>`,
// so `ctx-size = 8192` is the exact wire form (issue #4190).
function extractLlamaCppCtxSizeFromIni(value: unknown): number | undefined {
	if (typeof value !== "string") {
		return undefined;
	}
	const match = value.match(/(?:^|\n)\s*ctx-size\s*=\s*(-?\d+)\s*(?:$|\n)/);
	return match ? toPositiveNumberOrUndefined(match[1]) : undefined;
}

function extractLlamaCppConfiguredContextWindow(item: Record<string, unknown>): number | undefined {
	const status = item.status;
	if (!isRecord(status)) {
		return undefined;
	}
	const fromArgs = extractLlamaCppCtxSizeFromArgs(status.args);
	if (fromArgs !== undefined) {
		return fromArgs;
	}
	return extractLlamaCppCtxSizeFromIni(status.preset);
}

function extractLlamaCppInputCapabilities(payload: Record<string, unknown>): ("text" | "image")[] | undefined {
	const modalities = payload.modalities;
	if (!isRecord(modalities)) {
		return undefined;
	}
	return modalities.vision === true ? ["text", "image"] : ["text"];
}

/** Build a discovered row under its provider's endpoint type, when the provider has one. */
function buildProviderModel(providerConfig: DiscoveryProviderConfig, spec: ModelSpec<Api>): Model<Api> {
	const providerType = resolveProviderEndpointType(providerConfig.provider, providerConfig);
	return providerType ? buildDiscoveredModel(spec, providerType) : buildModel(spec);
}

export function discoverModelsByProviderType(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	switch (providerConfig.discovery.type) {
		case "ollama":
			return discoverOllamaModels(providerConfig, ctx);
		case "llama.cpp":
			return discoverLlamaCppModels(providerConfig, ctx);
		case "lm-studio":
		case "openai-models-list":
			return discoverOpenAIModelsList(providerConfig, ctx);
		case "proxy":
			return discoverProxyModels(providerConfig, ctx);
		case "litellm":
			return discoverLiteLLMModels(providerConfig, ctx);
		case "openrouter":
			return discoverOpenRouterModels(providerConfig, ctx);
		case "apple-foundation-models":
			return discoverAppleFoundationModels(providerConfig);
	}
}

/**
 * Lists OpenRouter's public chat roster for an endpoint that fronts OpenRouter
 * under its own URL and auth. The roster comes from openrouter.ai without
 * this provider's credentials; rows serve through the provider's `baseUrl`
 * (OpenRouter itself when omitted) and `api`, under OpenRouter's wire policy.
 */
async function discoverOpenRouterModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const specs = await fetchOpenRouterChatModels({
		fetch: ctx.fetch,
		timeoutMs: providerConfig.discovery.timeoutMs ?? REMOTE_DISCOVERY_TIMEOUT_MS,
	});
	if (!specs) throw new Error(`OpenRouter model list unavailable from ${OPENROUTER_BASE_URL}/models`);
	const models: Model<Api>[] = [];
	for (const spec of specs) {
		const model = skipAmbiguousModel(providerConfig.provider, spec.id, () =>
			buildProviderModel(providerConfig, {
				...spec,
				api: providerConfig.api,
				provider: providerConfig.provider,
				baseUrl: providerConfig.baseUrl ?? OPENROUTER_BASE_URL,
				headers: providerConfig.headers,
			}),
		);
		if (model) models.push(model);
	}
	return models;
}

/**
 * Offers Apple's on-device model when the in-process bridge reports it usable;
 * an ineligible device, disabled Apple Intelligence, or an omp build without
 * the bridge yields no models.
 */
async function discoverAppleFoundationModels(providerConfig: DiscoveryProviderConfig): Promise<Model<Api>[]> {
	const availability = await getAppleFoundationModelsAvailability();
	if (!availability.available) return [];
	const contextWindow = availability.contextSize ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
	return [
		buildModel({
			id: "on-device",
			name: availability.variant ? `Apple ${availability.variant}` : "Apple Foundation Model",
			api: providerConfig.api,
			provider: providerConfig.provider,
			baseUrl: providerConfig.baseUrl ?? "local://apple-foundation-models",
			reasoning: availability.reasoningCapable,
			input: availability.vision ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens: Math.min(contextWindow, DISCOVERY_DEFAULT_MAX_TOKENS),
			supportsTools: availability.toolCalling ?? true,
		} as ModelSpec<Api>),
	];
}

async function discoverOllamaModelMetadata(
	ctx: DiscoveryContext,
	endpoint: string,
	modelId: string,
	headers: Record<string, string> | undefined,
	customTimeoutMs?: number,
): Promise<OllamaDiscoveredModelMetadata | null> {
	const showUrl = `${endpoint}/api/show`;
	try {
		const payload = await withTimeoutSignal(discoveryProbeTimeoutMs(endpoint, 150, customTimeoutMs), async signal => {
			const response = await ctx.fetch(showUrl, {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({ model: modelId }),
				signal,
			});
			if (!response.ok) {
				return null;
			}
			return (await response.json()) as unknown;
		});
		if (!isRecord(payload)) {
			return null;
		}
		const contextWindow = extractOllamaContextWindow(payload);
		const capabilities = payload.capabilities;
		if (Array.isArray(capabilities)) {
			const normalized = new Set(
				capabilities.flatMap(capability => (typeof capability === "string" ? [capability.toLowerCase()] : [])),
			);
			const supportsVision = normalized.has("vision") || normalized.has("image");
			return {
				reasoning: normalized.has("thinking"),
				supportsTools: normalized.has("tools"),
				decision: normalized.has("decision"),
				input: supportsVision ? ["text", "image"] : ["text"],
				contextWindow,
			};
		}
		if (!isRecord(capabilities)) {
			return {
				input: ["text"],
				contextWindow,
			};
		}
		const supportsVision = capabilities.vision === true || capabilities.image === true;
		return {
			reasoning: typeof capabilities.thinking === "boolean" ? capabilities.thinking : undefined,
			supportsTools: typeof capabilities.tools === "boolean" ? capabilities.tools : undefined,
			decision: capabilities.decision === true,
			input: supportsVision ? ["text", "image"] : ["text"],
			contextWindow,
		};
	} catch {
		return null;
	}
}

export async function discoverOllamaModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const requestContext = gatewayDiscoveryContext(ctx, providerConfig);
	const endpoint = normalizeOllamaBaseUrl(providerConfig.baseUrl);
	const tagsUrl = `${endpoint}/api/tags`;
	const headers = { ...providerConfig.headers };
	const customTimeoutMs = providerConfig.discovery.timeoutMs;
	const payload = await fetchLocalDiscoveryJson(
		requestContext,
		tagsUrl,
		headers,
		discoveryProbeTimeoutMs(endpoint, 250, customTimeoutMs),
	);
	const entries = requireLocalRoster(payload, "models", tagsUrl).flatMap(item => {
		if (!isRecord(item)) return [];
		const name = typeof item.name === "string" ? item.name : "";
		const id = (typeof item.model === "string" && item.model) || name;
		return id ? [{ id, name: name || id }] : [];
	});
	const metadataById = new Map(
		await Promise.all(
			entries.map(
				async entry =>
					[
						entry.id,
						await discoverOllamaModelMetadata(requestContext, endpoint, entry.id, headers, customTimeoutMs),
					] as const,
			),
		),
	);
	return entries.map(entry => {
		const metadata = metadataById.get(entry.id);
		const spec = {
			id: entry.id,
			name: entry.name,
			api: providerConfig.api,
			provider: providerConfig.provider,
			baseUrl: `${endpoint}/v1`,
			...(providerConfig.providerType !== undefined ? { providerType: providerConfig.providerType } : {}),
			...(isBifrostGateway(providerConfig) ? { gateway: "bifrost" as const } : {}),
			reasoning: metadata?.reasoning,
			supportsTools: metadata?.supportsTools,
			input: metadata?.input ?? ["text"],
			imageInputDecoder: "stb",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: metadata?.contextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW,
			maxTokens: Math.min(metadata?.contextWindow ?? Number.POSITIVE_INFINITY, DISCOVERY_DEFAULT_MAX_TOKENS),
			headers: providerConfig.headers,
		} as ModelSpec<Api>;
		return buildProviderModel(providerConfig, metadata?.decision ? ollamaJudgeSpec(spec, endpoint) : spec);
	});
}

async function discoverLlamaCppServerMetadata(
	ctx: DiscoveryContext,
	baseUrl: string,
	headers: Record<string, string> | undefined,
	customTimeoutMs?: number,
): Promise<LlamaCppDiscoveredServerMetadata | null> {
	const propsUrl = `${toLlamaCppNativeBaseUrl(baseUrl)}/props`;
	try {
		const payload = await withTimeoutSignal(discoveryProbeTimeoutMs(baseUrl, 150, customTimeoutMs), async signal => {
			const response = await ctx.fetch(propsUrl, {
				headers,
				signal,
			});
			if (!response.ok) {
				return null;
			}
			return (await response.json()) as unknown;
		});
		if (!isRecord(payload)) {
			return null;
		}
		return {
			contextWindow: extractLlamaCppContextWindow(payload),
			maxTokens: extractLlamaCppMaxTokens(payload),
			input: extractLlamaCppInputCapabilities(payload),
		};
	} catch {
		return null;
	}
}

/** Default llama-server roots probed for the implicit provider: legacy first, then the current default. */
export const LLAMA_CPP_DEFAULT_BASE_URLS = ["http://127.0.0.1:8080", "http://127.0.0.1:9931"] as const;

export async function discoverLlamaCppModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const fallbacks = providerConfig.fallbackBaseUrls ?? [];
	try {
		return await discoverLlamaCppModelsAt(providerConfig, providerConfig.baseUrl, ctx);
	} catch (primaryError) {
		// Both default ports are candidates; a different app can own the first.
		// If neither yields a roster, prefer a real failure to a connect error.
		let failure = primaryError;
		for (const fallbackBaseUrl of fallbacks) {
			try {
				return await discoverLlamaCppModelsAt(providerConfig, fallbackBaseUrl, ctx);
			} catch (fallbackError) {
				if (
					failure instanceof DiscoveryEndpointUnavailableError &&
					!(fallbackError instanceof DiscoveryEndpointUnavailableError)
				) {
					failure = fallbackError;
				}
			}
		}
		throw failure;
	}
}

async function discoverLlamaCppModelsAt(
	providerConfig: DiscoveryProviderConfig,
	configuredBaseUrl: string | undefined,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const requestContext = gatewayDiscoveryContext(ctx, providerConfig);
	const baseUrl = normalizeLlamaCppBaseUrl(configuredBaseUrl);
	const modelsUrl = `${baseUrl}/models`;

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const customTimeoutMs = providerConfig.discovery.timeoutMs;
	const attempt = async (h: Record<string, string>) => {
		const [payload, metadata] = await Promise.all([
			fetchLocalDiscoveryJson(requestContext, modelsUrl, h, discoveryProbeTimeoutMs(baseUrl, 250, customTimeoutMs)),
			discoverLlamaCppServerMetadata(requestContext, baseUrl, h, customTimeoutMs),
		]);
		return [payload, metadata] as const;
	};
	const [payload, serverMetadata] = await withBearerKey(
		await ctx.getBearerApiKeyResolver(providerConfig.provider),
		baseHeaders,
		attempt,
	);
	const rows = requireLocalRoster(payload, "data", modelsUrl);
	const models = parseLlamaCppModelList(rows);
	if (rows.length > 0 && models.length === 0) {
		throw new Error(`Invalid model list from ${modelsUrl}: no model IDs`);
	}
	const discovered: Model<Api>[] = [];
	for (const item of models) {
		const { id, decision } = item;
		const contextWindow =
			item.runtimeContextWindow ??
			item.configuredContextWindow ??
			serverMetadata?.contextWindow ??
			item.trainingContextWindow ??
			DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		discovered.push(
			buildLlamaCppModel({
				id,
				name: id,
				api: decision ? "typesafe" : providerConfig.api,
				kind: decision ? "judge" : undefined,
				provider: providerConfig.provider,
				baseUrl,
				...(isBifrostGateway(providerConfig) ? { gateway: "bifrost" as const } : {}),
				reasoning: decision ? false : undefined,
				supportsTools: decision ? false : undefined,
				input: item.input ?? serverMetadata?.input ?? ["text"],
				imageInputDecoder: "stb",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow,
				maxTokens: decision ? null : resolveLlamaCppMaxTokens(contextWindow, serverMetadata?.maxTokens),
				headers: baseHeaders,
			}),
		);
	}
	return discovered;
}

export async function discoverLlamaCppModelRuntimeMetadata(
	model: Pick<Model<Api>, "provider" | "providerType" | "gateway" | "id" | "baseUrl" | "headers">,
	ctx: DiscoveryContext,
	customTimeoutMs?: number,
): Promise<DiscoveredModelRuntimeMetadata | undefined> {
	const requestContext = gatewayDiscoveryContext(ctx, model);
	const baseUrl = normalizeLlamaCppBaseUrl(model.baseUrl);
	// Probe the native `/models` endpoint (not the OpenAI-compatible `/v1/models`)
	// so the runtime `meta`, `status.args`, and `architecture.input_modalities`
	// fields survive; a Qwen model routed to chat-completions carries a `/v1`
	// base URL, which would otherwise send this to `/v1/models`.
	const nativeBaseUrl = toLlamaCppNativeBaseUrl(baseUrl);
	const modelsUrl = `${nativeBaseUrl}/models`;
	const baseHeaders: Record<string, string> = { ...model.headers };
	const attempt = async (headers: Record<string, string>) => {
		const [entries, serverMetadata] = await Promise.all([
			withTimeoutSignal(discoveryProbeTimeoutMs(nativeBaseUrl, 250, customTimeoutMs), async signal => {
				const response = await requestContext.fetch(modelsUrl, {
					headers,
					signal,
				});
				if (!response.ok) {
					return undefined;
				}
				const payload: unknown = await response.json();
				return isRecord(payload) ? parseLlamaCppModelList(payload.data) : [];
			}),
			discoverLlamaCppServerMetadata(requestContext, nativeBaseUrl, headers, customTimeoutMs),
		]);
		if (!entries) {
			return undefined;
		}
		const entry = entries.find(entry => entry.id === model.id);
		if (!entry) {
			return undefined;
		}
		const contextWindow =
			entry.runtimeContextWindow ??
			entry.configuredContextWindow ??
			serverMetadata?.contextWindow ??
			entry.trainingContextWindow;
		const input = entry.input ?? serverMetadata?.input;
		if (contextWindow === undefined) {
			return input === undefined ? undefined : { input };
		}
		return {
			contextWindow,
			maxTokens: resolveLlamaCppMaxTokens(contextWindow, serverMetadata?.maxTokens),
			...(input !== undefined ? { input } : {}),
		};
	};
	try {
		return await withBearerKey(await ctx.getBearerApiKeyResolver(model.provider), baseHeaders, attempt);
	} catch {
		return undefined;
	}
}

/**
 * Capability scores a gateway publishes per model (bifrost's `benchmarks`).
 * `OMP_AA_METRIC` picks which index feeds the picker's score column —
 * `coding` or `agentic` rank tool-driven work more faithfully than the
 * general index, and the gateway exposes all three.
 */
function gatewayBenchmarks(benchmarks: unknown): { int?: number; tps?: number } {
	if (!benchmarks || typeof benchmarks !== "object") return {};
	const metric = process.env.OMP_AA_METRIC?.trim().toLowerCase();
	const scoreKey = metric === "coding" || metric === "agentic" ? metric : "intelligence";
	const int = scoreKey in benchmarks ? toPositiveNumberOrUndefined(Reflect.get(benchmarks, scoreKey)) : undefined;
	const tps =
		"output_tokens_per_second" in benchmarks
			? toPositiveNumberOrUndefined(Reflect.get(benchmarks, "output_tokens_per_second"))
			: undefined;
	return { ...(int !== undefined ? { int } : {}), ...(tps !== undefined ? { tps } : {}) };
}

/** Resolve only declared gateway envelopes and aliases; model IDs stay opaque. */
function gatewayCatalogIdentities(
	providerConfig: DiscoveryProviderConfig,
	row: Record<string, unknown>,
): { provider: string; id: string }[] {
	if (typeof row.id !== "string") return [];
	let provider = typeof row.owned_by === "string" && row.owned_by !== "" ? row.owned_by : providerConfig.provider;
	let modelId = row.id;
	if (providerConfig.discovery.bifrost === true) {
		// The auth gateway exports a provider-qualified selector inside Bifrost's envelope.
		const envelope = modelId.startsWith("team-gateway/") ? modelId.slice("team-gateway/".length) : modelId;
		const slash = envelope.indexOf("/");
		if (slash <= 0 || slash === envelope.length - 1) return [];
		provider = envelope.slice(0, slash);
		modelId = envelope.slice(slash + 1);
	} else if (modelId.startsWith(`${provider}/`)) {
		modelId = modelId.slice(provider.length + 1);
	}
	const identities: { provider: string; id: string }[] = [];
	for (const [index, candidate] of [modelId, row.canonical_slug, row.alias].entries()) {
		if (typeof candidate !== "string" || candidate === "" || candidate.startsWith("@")) continue;
		const id = index > 0 && candidate.startsWith(`${provider}/`) ? candidate.slice(provider.length + 1) : candidate;
		if (id && !identities.some(identity => identity.id === id)) identities.push({ provider, id });
	}
	return identities;
}

function exactGatewayReference(
	id: string,
	identities: readonly { provider: string; id: string }[],
	references: ReturnType<typeof getBundledModelReferenceIndex>,
): ModelSpec<Api> | undefined {
	for (const identity of identities) {
		const reference = references.exact.get(identity.id.toLowerCase());
		if (reference?.id === identity.id && reference.provider === identity.provider) return reference;
	}
	const reference = references.exact.get(id.toLowerCase());
	return reference?.id === id ? reference : undefined;
}
/**
 * Re-probe LM Studio's native `/api/v0/models` for a single selected model so
 * its context window tracks the runtime lifecycle rather than the snapshot
 * captured at discovery time.
 *
 * A model discovered while unloaded is registered with `max_context_length`
 * (the architectural ceiling). When LM Studio JIT-loads it on first inference,
 * the running instance may serve a smaller `loaded_context_length` (user load
 * settings or context auto-fit). `getLmStudioNativeContextWindow` — invoked
 * inside `fetchLmStudioNativeModelMetadata` — prefers `loaded_context_length`
 * once `state === "loaded"`, so refreshing after selection swaps the stale
 * ceiling for the window the backend actually accepts (issue #9001). A later
 * unload re-probes back to `max_context_length`. This mirrors the llama.cpp
 * lazy-load refresh from #3310/#3311.
 *
 * `maxTokens` is carried through so the caller can re-cap output at the new
 * (possibly smaller) window; LM Studio native metadata reports no output cap
 * of its own.
 */
export async function discoverLmStudioModelRuntimeMetadata(
	model: Pick<Model<Api>, "provider" | "providerType" | "gateway" | "id" | "baseUrl" | "headers" | "maxTokens">,
	ctx: DiscoveryContext,
	customTimeoutMs?: number,
): Promise<DiscoveredModelRuntimeMetadata | undefined> {
	const requestContext = gatewayDiscoveryContext(ctx, model);
	const baseUrl = normalizeOpenAIModelsListBaseUrl(model.baseUrl);
	// Same loopback budget as the list probe and the llama.cpp sibling: a dead
	// desktop server must not stall model selection for the remote timeout.
	const timeoutMs = discoveryProbeTimeoutMs(baseUrl, 250, customTimeoutMs);
	const baseHeaders: Record<string, string> = { ...model.headers };
	const attempt = async (headers: Record<string, string>) => {
		const metadata = await withTimeoutSignal(timeoutMs, signal =>
			fetchLmStudioNativeModelMetadata(baseUrl, requestContext.fetch, { headers, signal }),
		);
		const entry = metadata?.get(model.id);
		if (!entry) {
			return undefined;
		}
		const contextWindow = entry.contextWindow;
		if (contextWindow === undefined) {
			return entry.input === undefined ? undefined : { input: entry.input };
		}
		return {
			contextWindow,
			...(typeof model.maxTokens === "number" ? { maxTokens: model.maxTokens } : {}),
			...(entry.input !== undefined ? { input: entry.input } : {}),
		};
	};
	try {
		return await withBearerKey(await ctx.getBearerApiKeyResolver(model.provider), baseHeaders, attempt);
	} catch {
		return undefined;
	}
}

/** Lowercased modality names collected from every shape an OpenAI-compatible row may use. */
function collectModalities(values: readonly unknown[]): Set<string> {
	const modalities = new Set<string>();
	for (const value of values) {
		if (!Array.isArray(value)) continue;
		for (const entry of value) {
			if (typeof entry === "string") modalities.add(entry.toLowerCase());
		}
	}
	return modalities;
}

/**
 * Lowercased input and output modalities a `/v1/models` row declares: the
 * `input`/`output`, top-level `*_modalities` and `architecture.*_modalities`
 * arrays, plus OpenRouter's `architecture.modality` summary (`text+image->text`).
 * Empty sets mean the row declares nothing.
 */
function readOpenAIModelsListModalities(item: {
	input?: unknown;
	output?: unknown;
	input_modalities?: unknown;
	output_modalities?: unknown;
	architecture?: unknown;
}): { input: Set<string>; output: Set<string> } {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const summary = typeof architecture?.modality === "string" ? architecture.modality.split("->") : [];
	const [summaryInput, summaryOutput] = summary.length === 2 ? summary.map(side => side.split("+")) : [];
	return {
		input: collectModalities([item.input, item.input_modalities, architecture?.input_modalities, summaryInput]),
		output: collectModalities([item.output, item.output_modalities, architecture?.output_modalities, summaryOutput]),
	};
}

/**
 * The runner a row's declared modalities name. Without text output,
 * `embeddings`, `rerank`, `decisions`, `speech` and `transcription` (the last
 * three are OpenRouter's) name their runners, and `audio` as the only output of
 * a row that takes text (or declares no input) is speech. Text-only output for
 * audio input without text is transcription. Other text-emitting rows, and
 * rows that declare nothing, stay on the chat API.
 */
function openAIModelsListModalityKind(modalities: {
	input: Set<string>;
	output: Set<string>;
}): OpenAIModelsListNonChatKind | undefined {
	const { input, output } = modalities;
	if (output.has("text")) {
		return output.size === 1 && input.has("audio") && !input.has("text") ? "stt" : undefined;
	}
	if (output.has("embedding") || output.has("embeddings")) return "embedding";
	if (output.has("rerank")) return "rerank";
	if (output.has("decisions")) return "judge";
	if (output.has("speech")) return "tts";
	if (output.has("transcription")) return "stt";
	if (output.size === 1 && output.has("audio") && (input.size === 0 || input.has("text"))) return "tts";
	return undefined;
}

/**
 * Read image-input support from an OpenAI-compatible `/v1/models` row. Handles
 * direct `input` arrays, Synthetic-style top-level `input_modalities`, and
 * OpenRouter-style `architecture.input_modalities`; returns undefined when none
 * is present so the bundled reference (or the `["text"]` default) can take over.
 */
function extractOpenAIModelsListInputCapabilities(item: {
	input?: unknown;
	input_modalities?: unknown;
	architecture?: unknown;
	metadata?: unknown;
}): ("text" | "image" | "audio")[] | undefined {
	return (
		readDiscoveryCatalogMetadata(item).input ??
		(isRecord(item.metadata)
			? readDiscoveryCatalogMetadata({ input_modalities: item.metadata.input_modalities }).input
			: undefined)
	);
}

const OPENAI_MODELS_LIST_NON_CHAT_APIS = {
	image: "openai-images",
	tts: "openai-speech",
	stt: "openai-transcriptions",
	embedding: "openai-embeddings",
	rerank: "openrouter-rerank",
	video: "openrouter-video",
	judge: "openai-decisions",
	// `/live` opens the root's `/v1/realtime` socket itself; the row only serves the live role.
	realtime: "openai-realtime",
} as const;

type OpenAIModelsListNonChatKind = keyof typeof OPENAI_MODELS_LIST_NON_CHAT_APIS;

const OPENAI_MODELS_LIST_MODE_KINDS: Partial<Record<string, OpenAIModelsListNonChatKind>> = {
	audio_speech: "tts",
	speech: "tts",
	tts: "tts",
	audio_transcription: "stt",
	transcription: "stt",
	stt: "stt",
	embedding: "embedding",
	embeddings: "embedding",
	rerank: "rerank",
	video: "video",
	video_generation: "video",
};

function asOpenAIModelsListNonChatKind(value: unknown): OpenAIModelsListNonChatKind | undefined {
	if (typeof value !== "string") return undefined;
	switch (value.toLowerCase()) {
		case "image":
			return "image";
		case "tts":
			return "tts";
		case "stt":
			return "stt";
		case "embedding":
			return "embedding";
		case "rerank":
			return "rerank";
		case "video":
			return "video";
		case "realtime":
			return "realtime";
		default:
			return undefined;
	}
}

/**
 * Map an explicit non-chat output modality onto the runner kind and API that
 * serves it, on the same OpenAI-compatible root the provider already serves
 * its model list from. Only a sole output that names its task is routed:
 * `embeddings` (`/embeddings`), `image` (`/images/generations`), and
 * OpenRouter's `speech` (`/audio/speech`) and `transcription`
 * (`/audio/transcriptions`). Outputs come from the row's arrays or
 * OpenRouter's `architecture.modality` summary (`text->speech`).
 *
 * Anything else stays chat. Rows that also emit `text` are ordinary
 * (multimodal) chat models, and an `audio` or `video` output alone cannot
 * distinguish a TTS SKU from a music generator, or a chat response from a
 * video-job API: Poe lists TTS voices, music generators and `gpt-audio` alike
 * as `text->audio` and serves them all on `/chat/completions`. Text from audio
 * input reads the same for a transcriber and an audio-understanding chat model.
 * OpenRouter's `decisions` output is left alone too: it names a task but not
 * the wire (OpenRouter's own `/decisions` takes the System One body, OpenAI's
 * Decisions API another). A row that declares nothing keeps the provider's
 * chat API.
 */
function extractOpenAIModelsListOutputTask(item: {
	output?: unknown;
	output_modalities?: unknown;
	architecture?: unknown;
}): { kind: KindApiKind; api: Api } | undefined {
	const architecture = isRecord(item.architecture) ? item.architecture : undefined;
	const summary = typeof architecture?.modality === "string" ? architecture.modality.split("->") : [];
	const output = collectModalities([
		item.output,
		item.output_modalities,
		architecture?.output_modalities,
		summary.length === 2 ? summary[1].split("+") : undefined,
	]);
	if (output.size !== 1) return undefined;
	const [modality] = output;
	switch (modality) {
		case "embedding":
		case "embeddings":
			return { kind: "embedding", api: "openai-embeddings" };
		case "image":
			return { kind: "image", api: "openai-images" };
		case "speech":
			return { kind: "tts", api: "openai-speech" };
		case "transcription":
			return { kind: "stt", api: "openai-transcriptions" };
		default:
			return undefined;
	}
}
/**
 * Reasoning tiers omp can send as `reasoning_effort` on OpenAI-compatible
 * chat routes. `none` is the wire off-switch rather than an effort tier,
 * `minimal` is rejected upstream by the GPT-6 generation, and `ultra` has no
 * omp effort equivalent (it fans out to subagents). Persistent is a Codex
 * mode, not a compatible chat effort. Drop all four from these ladders.
 */
const ADVERTISED_REASONING_EFFORTS: readonly Effort[] = [
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

/**
 * Image generators keep `minimal`: Gemini image models accept it (and default
 * to it); the GPT-6 rejection behind the chat ladder does not apply.
 */
const ADVERTISED_IMAGE_REASONING_EFFORTS: readonly Effort[] = [Effort.Minimal, ...ADVERTISED_REASONING_EFFORTS];

/** Advertised-effort vocabulary for a `/v1/models` row: image rows keep `minimal`. */
function advertisedReasoningLadder(
	item: Parameters<typeof readOpenAIModelsListModalities>[0] & { kind?: unknown },
): readonly Effort[] {
	const { output } = readOpenAIModelsListModalities(item);
	return asOpenAIModelsListNonChatKind(item.kind) === "image" || (output.size === 1 && output.has("image"))
		? ADVERTISED_IMAGE_REASONING_EFFORTS
		: ADVERTISED_REASONING_EFFORTS;
}

function advertisedReasoningEffort(
	value: unknown,
	ladder: readonly Effort[] = ADVERTISED_REASONING_EFFORTS,
): Effort | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.toLowerCase();
	return (ladder as readonly string[]).includes(normalized) ? (normalized as Effort) : undefined;
}

function extractReasoningLevels(value: unknown, ladder: readonly Effort[]): Effort[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const efforts: Effort[] = [];
	for (const entry of value) {
		const effort = advertisedReasoningEffort(isRecord(entry) ? entry.effort : entry, ladder);
		if (effort !== undefined && !efforts.includes(effort)) efforts.push(effort);
	}
	if (efforts.length === 0) return undefined;
	// Report the canonical least-to-most order regardless of wire order.
	efforts.sort((left, right) => ladder.indexOf(left) - ladder.indexOf(right));
	return efforts;
}

/**
 * Discovery reads a `/v1/models` row's own reasoning ladder unless the provider
 * opts out with `discovery.advertisedReasoning: false`. An endpoint that
 * advertises tiers its route does not actually accept would otherwise get a
 * picker the wire rejects; opting out falls back to the bundled reference.
 */
function advertisedReasoningEnabled(providerConfig: DiscoveryProviderConfig): boolean {
	return providerConfig.discovery.advertisedReasoning !== false;
}

/**
 * Read server-advertised reasoning support from an OpenAI-compatible
 * `/v1/models` row. codex-lb nests the Codex registry fields under `metadata`
 * (`supported_reasoning_levels: [{ effort }]`, `default_reasoning_level`);
 * other gateways may advertise the same fields top-level, along with
 * `reasoning_effort_map` (where an unserved request lands) and
 * `reasoning_required`. The shared bifrost/omp wire shape (also OpenRouter's)
 * carries the ladder as an object, `reasoning: { supported_efforts,
 * default_effort, mandatory }`. A row sending both shapes keeps the flat ladder
 * and ignores the object, and each default applies only to the ladder of its
 * own shape. Returns undefined when the row says nothing usable about reasoning.
 *
 * An explicit non-reasoning declaration is reported as `{ kind: "none" }`
 * rather than `undefined`: the caller must be able to tell "this endpoint says
 * the model does not reason" (which outranks a reasoning-enabled bundled
 * reference) from "the endpoint is silent" (which leaves the reference in
 * charge). A stray ladder beside `reasoning: false` is ignored.
 */
function extractAdvertisedReasoning(
	item: {
		metadata?: unknown;
		supported_reasoning_levels?: unknown;
		default_reasoning_level?: unknown;
		reasoning?: unknown;
		reasoning_effort_map?: unknown;
		reasoning_required?: unknown;
	},
	ladder: readonly Effort[] = ADVERTISED_REASONING_EFFORTS,
): AdvertisedReasoning | undefined {
	const metadata = isRecord(item.metadata) ? item.metadata : undefined;
	// codex-lb nests every reasoning field under `metadata`; read the denial from
	// the same place the ladder below comes from, or a nested `reasoning: false`
	// would keep the reference dial alive.
	const reasoning = metadata?.reasoning ?? item.reasoning;
	if (reasoning === false) return { kind: "none" };
	const flatLevels = metadata?.supported_reasoning_levels ?? item.supported_reasoning_levels;
	const reasoningObject = flatLevels == null && isRecord(reasoning) ? reasoning : undefined;
	const raw = reasoningObject ? reasoningObject.supported_efforts : flatLevels;
	// Like the OpenRouter catalog mapper, read only `mandatory: true`: a defaulted
	// `false` must not veto an identity lock. A flat `reasoning_required`, even
	// `false`, keeps precedence.
	const requiresEffort =
		metadata?.reasoning_required ??
		item.reasoning_required ??
		(reasoningObject?.mandatory === true ? true : undefined);
	const efforts = extractReasoningLevels(raw, ladder);
	if (efforts === undefined) {
		if (reasoning === true) return { kind: "native" };
		return requiresEffort === true && reasoningObject?.mandatory === true
			? { kind: "native", requiresEffort: true }
			: undefined;
	}
	const rawDefault = reasoningObject
		? reasoningObject.default_effort
		: (metadata?.default_reasoning_level ?? item.default_reasoning_level);
	const defaultLevel = advertisedReasoningEffort(rawDefault, ladder);
	const effortMap = extractReasoningEffortMap(metadata?.reasoning_effort_map ?? item.reasoning_effort_map);
	return {
		kind: "ladder",
		efforts,
		// `none` is the wire off-switch rather than a tier, so it never enters
		// `efforts`; remembering that the endpoint listed it is what lets a
		// thinking-off request send `reasoning_effort: "none"` instead of being
		// clamped to the lowest tier.
		acceptsNone: advisoryEffortEntries(raw).includes("none"),
		...(defaultLevel !== undefined && efforts.includes(defaultLevel) ? { defaultLevel } : {}),
		...(effortMap !== undefined ? { effortMap } : {}),
		// An explicit `false` is kept so it outranks an identity default that locks reasoning on.
		...(typeof requiresEffort === "boolean" ? { requiresEffort } : {}),
	};
}

/** Raw effort strings a row lists, before the `Effort` vocabulary filters them. */
function advisoryEffortEntries(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.flatMap(entry => {
		const raw = isRecord(entry) ? entry.effort : entry;
		return typeof raw === "string" ? [raw.toLowerCase()] : [];
	});
}

/**
 * A row's requested → served aliases (`{"medium": "high"}` for a low/high/max
 * route). Any ordinary depth may be requested; served values must be ladder tiers.
 */
function extractReasoningEffortMap(value: unknown): Partial<Record<Effort, Effort>> | undefined {
	if (!isRecord(value)) return undefined;
	let effortMap: Partial<Record<Effort, Effort>> | undefined;
	for (const [rawRequested, rawServed] of Object.entries(value)) {
		const requested = rawRequested.toLowerCase() as StandardEffort;
		const served = advertisedReasoningEffort(rawServed);
		if (served !== undefined && STANDARD_EFFORTS.includes(requested)) (effortMap ??= {})[requested] = served;
	}
	return effortMap;
}

/**
 * Reasoning surface of an image-generation row: only the ladder the row itself
 * advertises, which image transports forward per request (Bifrost passes it as
 * `extra_params.reasoning_effort`). Rows without a ladder stay non-reasoning.
 */
function advertisedImageThinking(
	providerConfig: DiscoveryProviderConfig,
	item: Parameters<typeof extractAdvertisedReasoning>[0],
): { reasoning: boolean; thinking?: ThinkingConfig } {
	const advertised = advertisedReasoningEnabled(providerConfig)
		? extractAdvertisedReasoning(item, ADVERTISED_IMAGE_REASONING_EFFORTS)
		: undefined;
	if (advertised?.kind !== "ladder") return { reasoning: false };
	return {
		reasoning: true,
		thinking: {
			mode: "effort",
			efforts: advertised.efforts,
			defaultLevel: advertised.defaultLevel ?? advertised.efforts[0],
		},
	};
}

interface OpenAIModelsListItem {
	id?: string;
	name?: unknown;
	display_name?: unknown;
	description?: unknown;
	max_model_len?: unknown;
	context_length?: unknown;
	max_input_tokens?: unknown;
	max_output_tokens?: unknown;
	pricing?: unknown;
	max_completion_tokens?: unknown;
	max_tokens?: unknown;
	limits?: unknown;
	top_provider?: unknown;
	input?: unknown;
	input_modalities?: unknown;
	output?: unknown;
	output_modalities?: unknown;
	architecture?: unknown;
	mode?: unknown;
	metadata?: unknown;
	supported_reasoning_levels?: unknown;
	default_reasoning_level?: unknown;
	kind?: unknown;
	expected_response_model?: unknown;
	supported_parameters?: unknown;
	reasoning?: unknown;
	reasoning_effort_map?: unknown;
	reasoning_required?: unknown;
	service_tiers?: unknown;
	supports_tools?: unknown;
	/** omp auth-gateway exports name the upstream API each re-exported route speaks. */
	api?: unknown;
	benchmarks?: unknown;
	/** Bifrost: a decision model's `{ max_questions, max_state_tokens, sharp_batch }`. */
	judgment_limits?: unknown;
}

export async function discoverOpenAIModelsList(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const injectV1 = providerConfig.discovery.injectV1 ?? true;
	// `injectV1: false` resolves `/models` against the configured base URL
	// verbatim — no `/v1` suffix is injected. Gateways that root their
	// OpenAI-compatible surface at a versioned path (e.g.
	// `https://api.opper.ai/v3/compat`) serve a different, often much smaller,
	// model list under a forced `/v1/models`; discovery must match the chat
	// base URL exactly so the full catalog is surfaced.
	const baseUrl = injectV1
		? normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl)
		: normalizeBareDiscoveryBaseUrl(providerConfig.baseUrl);
	const modelsUrl = appendModelsPath(baseUrl);

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	// LM Studio is a desktop server reached over loopback, so an unanswered
	// probe means "not installed / not running", never "slow link": give it the
	// same tight budget the other implicit local engines use instead of the
	// remote one, which made every startup with no LM Studio running wait out
	// the full connect timeout on platforms that do not refuse instantly
	// (issue #12945). Non-loopback hosts and an explicit `timeoutMs` keep the
	// generous budget via {@link discoveryProbeTimeoutMs}.
	const lmStudio = providerConfig.discovery.type === "lm-studio";
	const timeoutMs = lmStudio
		? discoveryProbeTimeoutMs(baseUrl, 250, providerConfig.discovery.timeoutMs)
		: (providerConfig.discovery.timeoutMs ?? REMOTE_DISCOVERY_TIMEOUT_MS);
	const attempt = async (h: Record<string, string>) => {
		const nativeMetadataPromise = lmStudio
			? withTimeoutSignal(timeoutMs, signal =>
					fetchLmStudioNativeModelMetadata(baseUrl, gatewayDiscoveryContext(ctx, providerConfig).fetch, {
						headers: h,
						signal,
					}),
				).catch(() => null)
			: Promise.resolve(null);
		const [payload, nativeMetadata] = await Promise.all([
			(async () => {
				if (lmStudio) {
					const local = await fetchLocalDiscoveryJson(
						gatewayDiscoveryContext(ctx, providerConfig),
						modelsUrl,
						h,
						timeoutMs,
					);
					const data = requireLocalRoster(local, "data", modelsUrl) as OpenAIModelsListItem[];
					return { data, keyStatuses: [] as unknown[] };
				}
				return withTimeoutSignal(timeoutMs, async signal => {
					// Paging belongs only to Bifrost discovery, never the inference base URL
					// or ordinary OpenAI-compatible providers that may reject these params.
					const paginationUrl = providerConfig.discovery.bifrost === true ? new URL(modelsUrl) : undefined;
					if (paginationUrl) paginationUrl.searchParams.set("page_size", "1000");
					let pageUrl = paginationUrl?.toString() ?? modelsUrl;
					let data: OpenAIModelsListItem[] | undefined;
					let seenPageTokens: Set<string> | undefined;
					const keyStatuses: unknown[] = [];
					// The existing hard deadline bounds the whole listing, including servers
					// that keep inventing continuation tokens or ignore an aborted fetch.
					while (true) {
						signal.throwIfAborted();
						const res = await ctx.fetch(
							pageUrl,
							withGatewayRequestHeaders(
								pageUrl,
								{ headers: h, signal },
								{
									provider: providerConfig.provider,
									providerType: providerConfig.providerType,
									baseUrl,
									gateway: providerConfig.discovery.bifrost ? "bifrost" : providerConfig.gateway,
									requestPurpose: "discovery",
								},
							),
						);
						if (!res.ok) {
							// Continuation tokens are opaque and must not leak into diagnostics.
							throw new DiscoveryHttpError(res.status, modelsUrl);
						}
						const page = (await res.json()) as {
							data?: OpenAIModelsListItem[];
							next_page_token?: unknown;
							key_statuses?: unknown;
						};
						// A body without a data array fails discovery instead of listing
						// nothing: an empty listing would replace the cached catalog.
						if (!isRecord(page) || !Array.isArray(page.data)) {
							throw new Error("Malformed model-list response: expected a data array");
						}
						if (!paginationUrl) return { data: page.data, keyStatuses };
						if (Array.isArray(page.key_statuses)) keyStatuses.push(...page.key_statuses);
						if (data) {
							for (const item of page.data) data.push(item);
						} else {
							data = page.data;
						}
						const nextPageToken = page.next_page_token;
						if (nextPageToken === undefined || nextPageToken === null || nextPageToken === "") {
							return { data, keyStatuses };
						}
						if (typeof nextPageToken !== "string") {
							throw new Error("Malformed model-list response: expected a string next_page_token");
						}
						seenPageTokens ??= new Set<string>();
						if (seenPageTokens.has(nextPageToken)) {
							throw new Error("Malformed model-list response: repeated next_page_token");
						}
						seenPageTokens.add(nextPageToken);
						paginationUrl.searchParams.set("page_token", nextPageToken);
						pageUrl = paginationUrl.toString();
					}
				});
			})(),
			nativeMetadataPromise,
		]);
		return [payload, nativeMetadata] as const;
	};
	const [payload, nativeMetadata] = await withBearerKey(
		await ctx.getBearerApiKeyResolver(providerConfig.provider),
		baseHeaders,
		attempt,
	);
	const models = payload.data.filter(item => typeof item?.id === "string" && item.id.trim() !== "");
	const references = getBundledModelReferenceIndex();
	// An unquoted remote price stays unknown; local runtimes have no remote bill.
	const unpricedCost: Model["cost"] =
		providerConfig.discovery.type === "lm-studio"
			? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
			: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true };
	const endpointMetadata = models.map(item => {
		// A row sending both reasoning shapes keeps the flat ladder (see
		// `extractAdvertisedReasoning`), so the object's ladder, default and
		// mandatory flag must not reach the row's published metadata either: its
		// default would otherwise pair with the flat ladder as the inherited one.
		const flatLevels =
			(isRecord(item.metadata) ? item.metadata.supported_reasoning_levels : undefined) ??
			item.supported_reasoning_levels;
		const row = item as Record<string, unknown>;
		const rowMetadata = readDiscoveryCatalogMetadata(
			flatLevels != null && isRecord(item.reasoning) ? { ...row, reasoning: undefined } : row,
		);
		const nestedMetadata = isRecord(item.metadata)
			? readDiscoveryCatalogMetadata({
					display_name:
						typeof item.metadata.display_name === "string" ? item.metadata.display_name.trim() : undefined,
					context_window: item.metadata.context_window,
					input_modalities: item.metadata.input_modalities,
				})
			: undefined;
		const published = nestedMetadata ? mergeDiscoveryCatalogMetadata(rowMetadata, nestedMetadata) : rowMetadata;
		const advertisedReasoning = advertisedReasoningEnabled(providerConfig)
			? extractAdvertisedReasoning(item, advertisedReasoningLadder(item))
			: undefined;
		if (!advertisedReasoning) return published;
		if (advertisedReasoning.kind === "none") {
			return mergeDiscoveryCatalogMetadata({ reasoning: false, efforts: [] }, published);
		}
		// The row confirms reasoning without a controllable ladder: capability only, no tiers.
		if (advertisedReasoning.kind === "native") {
			return mergeDiscoveryCatalogMetadata(published, { reasoning: true });
		}
		// A route's own advertised ladder fills gaps before external catalog
		// enrichment; explicit false flags and empty lists remain authoritative.
		return mergeDiscoveryCatalogMetadata(published, {
			reasoning: true,
			efforts: advertisedReasoning.efforts,
			...(advertisedReasoning.defaultLevel !== undefined ? { defaultEffort: advertisedReasoning.defaultLevel } : {}),
			publishedMetadata: {
				reasoning: {
					supportedEfforts: advertisedReasoning.efforts,
					...(advertisedReasoning.defaultLevel !== undefined
						? { defaultEffort: advertisedReasoning.defaultLevel }
						: {}),
				},
			},
		});
	});
	const metadata = [...endpointMetadata];
	const identities = models.map(item => gatewayCatalogIdentities(providerConfig, item as Record<string, unknown>));
	// Enrich existing selectors only, before placeholders or bundled fallbacks erase presence.
	// Local runtime discovery never reaches out to a public or configured vendor gateway.
	if (providerConfig.discovery.type !== "lm-studio") {
		const requests = identities.flatMap((candidates, index) =>
			candidates.map(identity => ({
				index,
				...identity,
				metadata: metadata[index],
				allowCatalogCost: false,
				skipBifrost: true,
			})),
		);
		const enriched = await enrichDiscoveryCatalogMetadata(requests, ctx.fetch);
		for (const [index, request] of requests.entries()) {
			metadata[request.index] = mergeDiscoveryCatalogMetadata(metadata[request.index], enriched[index]);
		}
	}
	const discovered: Model<Api>[] = [];
	for (const [index, item] of models.entries()) {
		const id = item.id;
		if (!id) continue;
		if (providerConfig.discovery.type === "litellm" && !isSelectableLiteLLMModelMode(item.mode)) continue;
		const row = item as Record<string, unknown>;
		const endpointModelMetadata = endpointMetadata[index]!;
		const sourceMetadata = metadata[index]!;
		// The row's own published values are authoritative; `"0"` prices, `false`
		// flags, and empty lists are quotes, absent fields are unknown.
		const rowName = sourceMetadata.name;
		const rowCost = endpointModelMetadata.cost ?? wirePricingToModelCost(item.pricing);
		const publishedMetadata = sourceMetadata.publishedMetadata ?? wireRowToPublishedMetadata(row);
		const rowMaxInputTokens =
			toPositiveNumberOrUndefined(item.max_input_tokens) ?? endpointModelMetadata.maxInputTokens;
		// Total-window aliases precede an input-only cap; keep catalog values
		// separate so only endpoint limits are treated as published quotes. A
		// registry's nested route identity (codex-lb `metadata.context_window`)
		// outranks a flat `context_window` beside it.
		const rowWindow =
			toPositiveNumberOrUndefined(item.max_model_len) ?? toPositiveNumberOrUndefined(item.context_length);
		const metadataWindow = isRecord(item.metadata)
			? toPositiveNumberOrUndefined(item.metadata.context_window)
			: undefined;
		const publishedWindow =
			rowWindow ??
			metadataWindow ??
			endpointModelMetadata.contextWindow ??
			toPositiveNumberOrUndefined(item.max_input_tokens);
		const limits = isRecord(item.limits) ? item.limits : undefined;
		const maxOutputTokens = toTokenLimitOrUndefined(limits?.max_output_tokens);
		const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
		// A direct/native cap is published unless a nested serving limit wins.
		// Nested output caps retain their existing context-window clamping.
		const nestedOnlyOutputCap =
			isRecord(item.limits) &&
			item.limits.max_output_tokens !== undefined &&
			row.max_output_tokens === undefined &&
			row.max_completion_tokens === undefined &&
			row.max_tokens === undefined &&
			row.maxTokens === undefined &&
			(!isRecord(row.limit) || row.limit.output === undefined) &&
			endpointModelMetadata.publishedMetadata?.topProvider?.maxCompletionTokens === undefined;
		const publishedMaxTokens =
			maxOutputTokens !== undefined
				? undefined
				: (toTokenLimitOrUndefined(item.max_output_tokens) ??
					toTokenLimitOrUndefined(item.max_completion_tokens) ??
					toTokenLimitOrUndefined(topProvider?.max_completion_tokens) ??
					toTokenLimitOrUndefined(item.max_tokens) ??
					(nestedOnlyOutputCap ? undefined : toTokenLimitOrUndefined(endpointModelMetadata.maxTokens)));
		// Bifrost publishes each decision model's judgment request limits.
		const advertisedJudgmentLimits = isRecord(item.judgment_limits) ? item.judgment_limits : undefined;
		const judgmentLimits = advertisedJudgmentLimits && {
			questionsMax: toTokenLimitOrUndefined(advertisedJudgmentLimits.max_questions),
			stateTokens: toTokenLimitOrUndefined(advertisedJudgmentLimits.max_state_tokens),
			batchSharp: toTokenLimitOrUndefined(advertisedJudgmentLimits.sharp_batch),
		};
		const publishedFields = {
			...(providerConfig.providerType !== undefined ? { providerType: providerConfig.providerType } : {}),
			...(providerConfig.discovery.bifrost || isBifrostGateway(providerConfig)
				? { gateway: "bifrost" as const }
				: {}),
			...(sourceMetadata.description !== undefined ? { description: sourceMetadata.description } : {}),
			...(sourceMetadata.maxInputTokens !== undefined
				? { maxInputTokens: sourceMetadata.maxInputTokens }
				: rowMaxInputTokens !== undefined
					? { maxInputTokens: rowMaxInputTokens }
					: {}),
			...(publishedMetadata ? { publishedMetadata } : {}),
			// Bifrost forwards the serving provider's own `usage.cost` report.
			...(providerConfig.discovery.bifrost === true ? { reportsUsageCost: true } : {}),
			...(judgmentLimits && Object.values(judgmentLimits).some(limit => limit !== undefined)
				? { judgmentLimits }
				: {}),
		};
		// Unquoted gateway prices remain unknown; another deployment is not a rate card.
		const modalities = readOpenAIModelsListModalities(item);
		if (modalities.output.size === 1 && modalities.output.has("image")) {
			discovered.push(
				buildModel({
					id,
					name: rowName ?? id,
					kind: "image",
					api: "openai-images",
					provider: providerConfig.provider,
					baseUrl,
					headers: baseHeaders,
					...advertisedImageThinking(providerConfig, item),
					input: extractOpenAIModelsListInputCapabilities(item) ?? ["text"],
					supportsTools: false,
					cost: rowCost ?? unpricedCost,
					contextWindow: publishedWindow ?? null,
					maxTokens: publishedMaxTokens ?? null,
					...publishedFields,
				}),
			);
			continue;
		}
		const nativeMetadataForModel = nativeMetadata?.get(id);
		// Bundled intrinsic fallback requires an exact identity, never a family,
		// suffix or larger-limit deployment selected by fuzzy reference matching.
		const reference = exactGatewayReference(id, identities[index]!, references);
		// Bifrost's TypeSafe provider serves only System One judgments. Its
		// catalog uses provider-prefixed IDs even when task metadata is absent.
		// Send that exact selector: Bifrost routes an unqualified id to whichever
		// provider lists it (e.g. a reseller not configured for spending). The bare
		// upstream ID is the producer TypeSafe answers under, so it stays the
		// expected response identity and alias/pin validation still applies.
		// `/v1/decisions` has a different kind/value wire shape; it is not the
		// OpenRouter Decisions API despite sharing the endpoint basename.
		// A row Bifrost forwards with a declared `kind: "judge"` (e.g. omp's own
		// gateway exporting a TypeSafe judge) is a judge too: it rides the same
		// native integration under its full Bifrost id instead of posing as chat.
		const bifrostTypeSafe =
			providerConfig.discovery.type === "openai-models-list" &&
			providerConfig.discovery.bifrost === true &&
			id.startsWith("typesafe/") &&
			id.length > "typesafe/".length;
		const bifrostDeclaredJudge =
			providerConfig.discovery.type === "openai-models-list" &&
			providerConfig.discovery.bifrost === true &&
			typeof item.kind === "string" &&
			item.kind.toLowerCase() === "judge";
		if (bifrostTypeSafe || bifrostDeclaredJudge) {
			discovered.push(
				buildModel({
					id,
					requestModelId: id,
					...(bifrostTypeSafe
						? { expectedResponseModelId: id.slice("typesafe/".length) }
						: typeof item.expected_response_model === "string" &&
							item.expected_response_model.trim().length > 0 && {
								expectedResponseModelId: item.expected_response_model,
							}),
					name: rowName ?? reference?.name ?? id,
					kind: "judge",
					api: "typesafe",
					provider: providerConfig.provider,
					baseUrl: `${baseUrl.replace(/\/v1$/, "")}/typesafe`,
					headers: baseHeaders,
					reasoning: false,
					// A row's published modalities describe its chat surface, not System One:
					// ExperientalLabs' clef lists image input yet refuses image assets in
					// judgments. Only documented TypeSafe JEV models take judgment images,
					// whether reached directly (`typesafe/<jev>`) or re-exported by a gateway.
					input: isDocumentedJevModel(/(?:^|\/)typesafe\/([^/]+)$/.exec(id)?.[1] ?? "")
						? ["text", "image"]
						: ["text"],
					supportsTools: false,
					cost: rowCost ?? unpricedCost,
					contextWindow: publishedWindow ?? reference?.contextWindow ?? null,
					maxTokens: publishedMaxTokens ?? null,
					...(publishedWindow === undefined && reference?.contextWindow != null
						? { estimatedLimits: ["contextWindow"] }
						: {}),
					...publishedFields,
				}),
			);
			continue;
		}
		const mode = typeof item.mode === "string" ? item.mode.toLowerCase() : undefined;
		const declaredKind = asOpenAIModelsListNonChatKind(item.kind);
		const referenceKind = asOpenAIModelsListNonChatKind(reference?.kind);
		const referenceNonChatKind =
			referenceKind && reference?.api === OPENAI_MODELS_LIST_NON_CHAT_APIS[referenceKind]
				? referenceKind
				: undefined;
		const modeKind = mode ? OPENAI_MODELS_LIST_MODE_KINDS[mode] : undefined;
		const nonChatKind =
			declaredKind ??
			modeKind ??
			(isRealtimeVoiceRow(id, modalities) ? "realtime" : undefined) ??
			openAIModelsListModalityKind(modalities) ??
			referenceNonChatKind;
		if (nonChatKind) {
			const input =
				nonChatKind === "video" || nonChatKind === "image"
					? (extractOpenAIModelsListInputCapabilities(item) ?? ["text"])
					: ["text"];
			discovered.push(
				buildModel({
					id,
					name: rowName ?? reference?.name ?? id,
					kind: nonChatKind,
					api: OPENAI_MODELS_LIST_NON_CHAT_APIS[nonChatKind],
					provider: providerConfig.provider,
					baseUrl,
					headers: baseHeaders,
					...(nonChatKind === "image" ? advertisedImageThinking(providerConfig, item) : { reasoning: false }),
					input,
					supportsTools: false,
					cost: rowCost ?? unpricedCost,
					contextWindow:
						nonChatKind === "embedding"
							? (publishedWindow ?? reference?.contextWindow ?? null)
							: (publishedWindow ?? null),
					maxTokens: publishedMaxTokens ?? null,
					...(nonChatKind === "embedding" && publishedWindow === undefined && reference?.contextWindow != null
						? { estimatedLimits: ["contextWindow"] }
						: {}),
					...publishedFields,
				} as ModelSpec<Api>),
			);
			continue;
		}
		// Output modalities alone do not identify the request route: some
		// providers return media from chat completions, while others require a
		// dedicated endpoint. Keep ambiguous rows on the configured chat API.

		const input = nativeMetadataForModel?.input ?? sourceMetadata.input ?? reference?.input ?? ["text"];
		// Opt-in: a chat-completions gateway whose direct OpenAI ids actually
		// speak `/responses` (GPT-5.6 / GPT-6 reject `reasoning_effort: "max"`
		// and tools-with-reasoning on `/chat/completions`). Reseller ids stay
		// on the provider api.
		const responsesOptIn =
			providerConfig.discovery.type === "openai-models-list" &&
			providerConfig.discovery.openaiResponses === true &&
			providerConfig.api === "openai-completions";
		const routeDirectOpenAIResponses = responsesOptIn && isDirectOpenAIResponsesDiscoveryId(id);
		// An omp auth-gateway route re-exported through the same gateway names its
		// upstream API; Responses upstreams stay on `/responses` end to end instead
		// of being downgraded to chat completions at the first hop.
		const routeGatewayResponses =
			responsesOptIn && (item.api === "openai-responses" || item.api === "openai-codex-responses");
		const api =
			providerConfig.discovery.type === "litellm"
				? resolveLiteLLMApi(row, id, providerConfig.api)
				: routeDirectOpenAIResponses || routeGatewayResponses
					? "openai-responses"
					: providerConfig.api;
		const reportedLimitsContextWindow = nestedLimitsContextWindow(limits);
		const reportedMaxTokens = advertisedOutputTokenLimit(item, limits);
		// The published window (max_model_len, then context_length, then a
		// top-level max_input_tokens cap), else nested input+output limits, else
		// local runtime metadata. LM Studio's native metadata (the only kind) reports
		// the window its loaded instance actually serves, which must beat the
		// architectural `context_window` its `/v1/models` row advertises (#3754).
		const publishedContextWindow =
			rowWindow ??
			metadataWindow ??
			nativeMetadataForModel?.contextWindow ??
			publishedWindow ??
			reportedLimitsContextWindow;
		const reportedContextWindow =
			publishedContextWindow ?? sourceMetadata.contextWindow ?? reference?.contextWindow ?? null;
		// A row that advertises a dedicated task answers through that task's
		// runner, not the provider's chat API: leaving it on chat both hides it
		// from its own role and offers the picker a model the chat endpoint
		// cannot serve (issue #13021). LM Studio lists decision models beside chat
		// models on `/v1/models`; only its native listing says they answer on
		// `/v1/decisions`, OpenAI's Decisions API.
		const task: { kind: ModelKind; api: Api } | undefined = nativeMetadataForModel?.decision
			? { kind: "judge", api: "openai-decisions" }
			: extractOpenAIModelsListOutputTask(item);
		if (task) {
			discovered.push(
				buildModel({
					id,
					name: rowName ?? reference?.name ?? id,
					api: task.api,
					kind: task.kind,
					provider: providerConfig.provider,
					baseUrl,
					reasoning: false,
					input,
					supportsTools: false,
					cost: rowCost ?? unpricedCost,
					// Embeddings and judges cap their input by context; other task
					// rows keep only the limits their source published.
					contextWindow:
						task.kind === "embedding" || task.kind === "judge"
							? reportedContextWindow
							: (publishedContextWindow ?? null),
					maxTokens: publishedMaxTokens ?? null,
					headers: baseHeaders,
					...((task.kind === "embedding" || task.kind === "judge") &&
					publishedContextWindow === undefined &&
					reportedContextWindow !== null
						? { estimatedLimits: ["contextWindow"] }
						: {}),
					...publishedFields,
				} as ModelSpec<Api>),
			);
			continue;
		}
		const contextWindow = reportedContextWindow ?? DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		// Limits filled from a similar-id reference or a local default keep the
		// model usable but are not published values, so they are never
		// re-exported as upstream quotes.
		const estimatedLimits: ("contextWindow" | "maxTokens")[] = [];
		if (publishedContextWindow === undefined) estimatedLimits.push("contextWindow");
		// A nested output cap that had to be clamped to the context window is not
		// the provider's quote, so it stays estimated along with reference/default.
		if (publishedMaxTokens === undefined && (reportedMaxTokens === undefined || reportedMaxTokens > contextWindow)) {
			estimatedLimits.push("maxTokens");
		}
		const useAdvertisedReasoning = advertisedReasoningEnabled(providerConfig);
		const efforts = useAdvertisedReasoning ? sourceMetadata.efforts : undefined;
		// Opting out of advertised reasoning keeps the reference's verdict: a row
		// without one stays non-reasoning instead of gaining a provisional ladder.
		const reasoning = useAdvertisedReasoning
			? (sourceMetadata.reasoning ?? ((efforts?.length ?? 0) > 0 || reference?.reasoning === true))
			: reference?.reasoning === true;
		const supportsReasoningEffort = reasoning && (efforts?.length ?? 0) > 0;
		const reasoningEffortSupport = useAdvertisedReasoning
			? discoveryReasoningEffortSupport(
					sourceMetadata,
					sourceMetadata.reasoning === undefined && reference?.reasoning === false && !supportsReasoningEffort,
				)
			: reference?.reasoningEffortSupport;
		const thinking = useAdvertisedReasoning
			? supportsReasoningEffort
				? {
						mode: "effort" as const,
						efforts: [...efforts!],
						...(sourceMetadata.defaultEffort && efforts!.includes(sourceMetadata.defaultEffort)
							? { defaultLevel: sourceMetadata.defaultEffort }
							: {}),
						...(sourceMetadata.mandatory === true ? { requiresEffort: true } : {}),
					}
				: undefined
			: inheritReferenceThinking(undefined, reference, providerConfig.provider);
		// Whether `reasoning_effort` is sent, and which wire value each tier maps to, are
		// host contracts, not model facts, so only a same-provider reference lends them.
		const referenceCompat =
			!useAdvertisedReasoning && reference?.provider === providerConfig.provider
				? (reference.compat as OpenAICompat | undefined)
				: undefined;
		const advertisedReasoning = useAdvertisedReasoning ? extractAdvertisedReasoning(item) : undefined;
		const supportsTools = sourceMetadata.supportsTools ?? reference?.supportsTools;
		// A gateway that publishes capability scores spares every client its own
		// benchmark API key: the publishers' rate limit is scoped to the
		// organisation, so one gateway refresh serves the whole fleet.
		const scores = gatewayBenchmarks(item.benchmarks);
		// Relays in front of the Codex backend republish its per-model tier list
		// (bare ids or codex-rs `{ id }` objects; codex-lb nests it under
		// `metadata`). It is what lets Ultrafast reach an advertising relay row.
		const serviceTiers = parseServiceTierIds(
			(isRecord(item.metadata) ? item.metadata.service_tiers : undefined) ?? item.service_tiers,
		);
		const spec = {
			id,
			name: rowName ?? reference?.name ?? id,
			api,
			kind: runnerApiKind(api),
			provider: providerConfig.provider,
			baseUrl,
			reasoning,
			reasoningEffortSupport,
			thinking,
			input,
			...(providerConfig.discovery.type === "lm-studio" ? { imageInputDecoder: "stb" as const } : {}),
			// Prices belong to this deployment, not a same-name upstream model.
			cost: rowCost ?? unpricedCost,
			contextWindow,
			...(scores.int !== undefined ? { int: scores.int } : {}),
			...(scores.tps !== undefined ? { tps: scores.tps } : {}),
			// A nested serving cap wins over flat aliases. Direct/native
			// published caps remain exact; nested limits, catalog enrichment,
			// the reference, and the local default fit the discovered window.
			maxTokens:
				publishedMaxTokens ??
				Math.min(
					reportedMaxTokens ??
						toTokenLimitOrUndefined(sourceMetadata.maxTokens) ??
						reference?.maxTokens ??
						discoveryDefaultMaxTokens(api),
					contextWindow,
				),
			...(estimatedLimits.length > 0 ? { estimatedLimits } : {}),
			...(supportsTools !== undefined ? { supportsTools } : {}),
			...publishedFields,
			headers: baseHeaders,
			...(serviceTiers !== undefined ? { serviceTiers } : {}),
			compat: {
				supportsStore: false,
				supportsDeveloperRole: false,
				...(useAdvertisedReasoning
					? {
							// Unknown controls are not an authored wire veto; explicit manual
							// selection is normalized separately from verified capabilities.
							...(reasoningEffortSupport !== "unknown"
								? { supportsReasoningEffort, omitReasoningEffort: !supportsReasoningEffort }
								: {}),
							trustExplicitThinkingOnly: true,
						}
					: {
							// A same-provider reference's verdict stands; another host's pin is not lent,
							// so a gateway serving its model keeps the gateway's default.
							...(referenceCompat
								? { supportsReasoningEffort: referenceCompat.supportsReasoningEffort ?? false }
								: {}),
							...(referenceCompat?.reasoningEffortMap
								? { reasoningEffortMap: referenceCompat.reasoningEffortMap }
								: {}),
							...(referenceCompat?.omitReasoningEffort !== undefined
								? { omitReasoningEffort: referenceCompat.omitReasoningEffort }
								: {}),
						}),
			},
		} as ModelSpec<Api>;
		// A published `mandatory: false` records an optional route but, like the
		// OpenRouter catalog mapper, never vetoes an identity lock: gateways default
		// the flag, while a thinking-variant lineage still rejects thinking off.
		if (
			thinking &&
			useAdvertisedReasoning &&
			sourceMetadata.mandatory === false &&
			resolveModelPolicy(spec).thinking?.requiresEffort !== true
		) {
			spec.thinking = { ...thinking, requiresEffort: false };
		}
		const model = skipAmbiguousModel(providerConfig.provider, id, () =>
			buildProviderModel(
				providerConfig,
				withAdvertisedEfforts(
					spec,
					advertisedReasoning?.kind === "ladder" && reasoningEffortSupport === "unsupported"
						? undefined
						: advertisedReasoning,
					api === "anthropic-messages",
				),
			),
		);
		if (model) discovered.push(model);
	}
	// Pro aliases only for the opted-in gateway path: an arbitrary Responses
	// endpoint is not known to accept `reasoning.mode`.
	const result =
		providerConfig.discovery.type === "openai-models-list" && providerConfig.discovery.openaiResponses === true
			? projectDiscoveredOpenAIProReasoningAliases(discovered)
			: discovered;
	const failedSubProviders = failedBifrostSubProviders(payload.keyStatuses);
	if (failedSubProviders.size > 0) bifrostListingFailures.set(result, failedSubProviders);
	return result;
}

const bifrostListingFailures = new WeakMap<readonly object[], ReadonlySet<string>>();

/**
 * Gateway sub-providers a Bifrost listing reported `list_models_failed` for on
 * every key, so their rows in that listing are missing or a last-known copy.
 */
export function bifrostListingFailedSubProviders(models: readonly object[]): ReadonlySet<string> | undefined {
	return bifrostListingFailures.get(models);
}

/** First id segment of a Bifrost row (`team-gateway/anthropic/x` → `team-gateway`), the gateway sub-provider. */
export function bifrostSubProvider(modelId: string): string | undefined {
	const slash = modelId.indexOf("/");
	return slash > 0 ? modelId.slice(0, slash) : undefined;
}

/** A sub-provider with at least one successful key still listed its own rows. */
function failedBifrostSubProviders(keyStatuses: readonly unknown[]): Set<string> {
	const failed = new Set<string>();
	const succeeded = new Set<string>();
	for (const status of keyStatuses) {
		if (!isRecord(status) || typeof status.provider !== "string" || status.provider === "") continue;
		if (status.status === "list_models_failed") failed.add(status.provider);
		else if (status.status === "success") succeeded.add(status.provider);
	}
	for (const provider of succeeded) failed.delete(provider);
	return failed;
}

/**
 * Runs one discovered model's catalog classification. Classification stays
 * strict, so an upstream id that names two vendors (`amazon/openai.gpt-...`)
 * throws; skip that one model rather than losing the provider's whole list.
 */
function skipAmbiguousModel<T>(provider: string, id: string, classify: () => T): T | undefined {
	try {
		return classify();
	} catch (error) {
		if (!(error instanceof AmbiguousIdentityError)) throw error;
		logger.warn("Skipping discovered model with an ambiguous identity", {
			provider,
			model: id,
			error: error.message,
		});
		return undefined;
	}
}

export async function discoverLiteLLMModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeLiteLLMDiscoveryBaseUrl(providerConfig.baseUrl);
	const references = getBundledModelReferenceIndex();
	const resolveReference = (id: string) => resolveModelReference(id, references) as ModelSpec<Api> | undefined;
	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? 10_000;
	const attempt = async (h: Record<string, string>) => {
		let authError: DiscoveryHttpError | undefined;
		const authAwareFetch: FetchImpl = async (input, init) => {
			const response = await ctx.fetch(
				input,
				withGatewayRequestHeaders(input, init, {
					provider: providerConfig.provider,
					providerType: providerConfig.providerType,
					gateway: providerConfig.gateway,
					baseUrl,
					requestPurpose: "discovery",
				}),
			);
			if (response.status === 401) {
				authError = new DiscoveryHttpError(response.status, String(input));
			}
			return response;
		};
		// `timeoutMs` (not an outer race) lets a slow later endpoint fail on its
		// own while metadata from the endpoints that already answered survives.
		const models = await fetchLiteLLMRichModels<Api>({
			api: providerConfig.api,
			provider: providerConfig.provider,
			baseUrl,
			headers: h,
			fetch: authAwareFetch,
			referenceResolver: resolveReference,
			resolveApi: (entry, id) => resolveLiteLLMApi(entry, id, providerConfig.api),
			timeoutMs,
		});
		if (authError && models === null) {
			throw authError;
		}
		return models;
	};
	const apiKey = await ctx.getBearerApiKeyResolver(providerConfig.provider);
	let richModels: ModelSpec<Api>[] | null;
	try {
		richModels = await withBearerKey(apiKey, baseHeaders, attempt);
	} catch {
		// The rich-metadata probes failed (auth, timeout, or network). The cheap
		// `/v1/models` fallback runs under its own independent budget and usually
		// still resolves the catalog, so try it rather than aborting discovery and
		// letting the caller cache an empty result (#10964). If the fallback also
		// fails, its error propagates.
		richModels = null;
	}
	if (richModels === null) {
		const models = await discoverOpenAIModelsList({ ...providerConfig, baseUrl }, ctx);
		const rebuilt: Model<Api>[] = [];
		for (const fallback of models) {
			const model = skipAmbiguousModel(providerConfig.provider, fallback.id, () =>
				buildDiscoveredModel(toModelSpec(fallback), "litellm"),
			);
			if (model) rebuilt.push(model);
		}
		return rebuilt;
	}
	const built: Model<Api>[] = [];
	for (const spec of richModels) {
		const model = skipAmbiguousModel(providerConfig.provider, spec.id, () =>
			buildProviderModel(providerConfig, {
				...spec,
				headers: baseHeaders,
				...(isBifrostGateway(providerConfig) ? { gateway: "bifrost" as const } : {}),
			}),
		);
		if (model) built.push(model);
	}
	return built;
}

/**
 * Discover models from an Anthropic+OpenAI-compatible reseller proxy that
 * exposes both `/v1/messages` and `/v1/chat/completions`, advertising each
 * model's wire capabilities through `supported_endpoint_types` on
 * `GET /v1/models` (new-api / one-api-style proxies).
 *
 * Routing per model:
 *   supported_endpoint_types: ["anthropic", ...] -> api: "anthropic-messages"
 *   supported_endpoint_types: ["openai"]         -> api: "openai-completions"
 *   missing / neither                            -> provider-level api fallback
 *
 * Anthropic models share the same baseUrl; the Anthropic SDK strips a
 * trailing `/v1` itself before appending `/v1/messages`, so the discovery
 * URL (which ends in `/v1`) round-trips correctly.
 */
export async function discoverProxyModels(
	providerConfig: DiscoveryProviderConfig,
	ctx: DiscoveryContext,
): Promise<Model<Api>[]> {
	const baseUrl = normalizeOpenAIModelsListBaseUrl(providerConfig.baseUrl);
	const modelsUrl = `${baseUrl}/models`;

	const baseHeaders: Record<string, string> = { ...providerConfig.headers };
	const timeoutMs = providerConfig.discovery.timeoutMs ?? 10_000;
	const attempt = async (h: Record<string, string>) =>
		withTimeoutSignal(timeoutMs, async signal => {
			return (await fetchDiscoveryJson(
				gatewayDiscoveryContext(ctx, { ...providerConfig, baseUrl }),
				modelsUrl,
				h,
				signal,
			)) as {
				data?: Array<{
					id?: string;
					name?: string;
					supported_endpoint_types?: string[];
					context_length?: number;
					pricing?: unknown;
					context_window?: unknown;
					max_output_tokens?: unknown;
					max_completion_tokens?: unknown;
					max_tokens?: unknown;
					limits?: unknown;
					top_provider?: unknown;
					input?: unknown;
					input_modalities?: unknown;
					architecture?: unknown;
					metadata?: unknown;
					supported_reasoning_levels?: unknown;
					default_reasoning_level?: unknown;
					reasoning?: unknown;
					reasoning_effort_map?: unknown;
					reasoning_required?: unknown;
				}>;
			};
		});
	const payload = await withBearerKey(
		await ctx.getBearerApiKeyResolver(providerConfig.provider),
		baseHeaders,
		attempt,
	);
	const items = payload.data ?? [];
	const discovered: Model<Api>[] = [];
	for (const item of items) {
		const id = item.id;
		if (!id) continue;
		const endpoints = item.supported_endpoint_types ?? [];
		const api: Api | undefined = endpoints.includes("anthropic")
			? "anthropic-messages"
			: endpoints.includes("openai")
				? "openai-completions"
				: providerConfig.api;
		if (!api) continue;
		const isAnthropic = api === "anthropic-messages";
		const reference = resolveModelReference(id, getBundledModelReferenceIndex());
		// Effort support is a host contract, so only a same-provider reference lends it.
		const referenceEffortSupport =
			reference?.provider === providerConfig.provider &&
			reference.compat &&
			"supportsReasoningEffort" in reference.compat
				? reference.compat.supportsReasoningEffort
				: undefined;
		// A proxy that dispatches with its own catalog advertises the ladder it
		// accepts for each row. That ladder is authoritative over the reference
		// guess: cross-provider references carry no thinking at all, so rows whose
		// ids are absent from the bundled catalog would otherwise stay
		// non-reasoning and never send `reasoning_effort`.
		const advertised = advertisedReasoningEnabled(providerConfig) ? extractAdvertisedReasoning(item) : undefined;
		const discoveryName = typeof item.name === "string" ? item.name.trim() : "";
		const displayName =
			(discoveryName && discoveryName !== id ? discoveryName : undefined) ??
			reference?.name ??
			stripBracketedModelIdAffixes(id) ??
			id;
		// Same row shapes the generic list discovery reads: Synthetic-style
		// `input_modalities`, OpenRouter-style `architecture.input_modalities`,
		// and a flat `input` array. Keep the bundled reference as the fallback so
		// silent rows behave exactly as before.
		const input = extractOpenAIModelsListInputCapabilities(item) ?? reference?.input ?? ["text"];
		const limits = isRecord(item.limits) ? item.limits : undefined;
		const reportedMaxTokens = advertisedOutputTokenLimit(item, limits);
		const contextWindow =
			toPositiveNumberOrUndefined(item.context_length) ??
			toTokenLimitOrUndefined(item.context_window) ??
			nestedLimitsContextWindow(limits) ??
			reference?.contextWindow ??
			DISCOVERY_DEFAULT_CONTEXT_WINDOW;
		const spec = {
			id,
			name: displayName,
			api,
			provider: providerConfig.provider,
			baseUrl,
			...(providerConfig.providerType !== undefined ? { providerType: providerConfig.providerType } : {}),
			...(isBifrostGateway(providerConfig) ? { gateway: "bifrost" as const } : {}),
			reasoning: reference?.reasoning,
			thinking: inheritReferenceThinking(undefined, reference, providerConfig.provider),
			input,
			// Adopt the resolved upstream model's bundled (models.dev) pricing
			// when the id maps to a known catalog entry; models that don't
			// resolve stay cost-unknown ($0).
			cost: wirePricingToModelCost(item.pricing) ??
				reference?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
			// Prefer what the API reports for this model; fall back to the
			// bundled reference, then a sane default. Cap the output limit at the
			// context window so a row cannot request more tokens than it accepts.
			contextWindow,
			maxTokens: Math.min(
				reportedMaxTokens ?? reference?.maxTokens ?? discoveryDefaultMaxTokens(api),
				contextWindow,
			),
			headers: baseHeaders,
			// OpenAI-compat fields are no-ops on anthropic models; the
			// Anthropic SDK ignores them. Provider-level disableStrictTools
			// flows in via #applyProviderCompat for the third-party-Anthropic
			// path. Cross-wire bundled compat is intentionally not copied:
			// request-shaping fields are provider-wire specific.
			compat: isAnthropic
				? undefined
				: {
						supportsStore: false,
						supportsDeveloperRole: false,
						...(referenceEffortSupport !== undefined ? { supportsReasoningEffort: referenceEffortSupport } : {}),
					},
		} as ModelSpec<Api>;
		const model = skipAmbiguousModel(providerConfig.provider, id, () =>
			buildProviderModel(providerConfig, withAdvertisedEfforts(spec, advertised, isAnthropic)),
		);
		if (model) discovered.push(model);
	}
	return discovered;
}

function normalizeLlamaCppBaseUrl(baseUrl?: string): string {
	const raw = baseUrl || LLAMA_CPP_DEFAULT_BASE_URLS[0];
	try {
		const parsed = new URL(raw);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		return `${parsed.protocol}//${parsed.host}${trimmedPath}`;
	} catch {
		return raw;
	}
}

function toLlamaCppNativeBaseUrl(baseUrl: string): string {
	return baseUrl.endsWith("/v1") ? baseUrl.slice(0, -3) : baseUrl;
}

/** Build a llama.cpp row at discovery and after registry overlays, preserving its native judgment route. */
export function buildLlamaCppModel(spec: ModelSpec<Api>): Model<Api> {
	if (spec.api === "typesafe") {
		// System One appends /v1/systemone, and chat adapter rules must not replace it.
		const baseUrl = toLlamaCppNativeBaseUrl(normalizeLlamaCppBaseUrl(spec.baseUrl));
		return buildModel({ ...spec, baseUrl, providerType: "llama.cpp" });
	}
	const baseUrl = spec.transport ? spec.baseUrl : normalizeLlamaCppBaseUrl(spec.baseUrl);
	const requestBaseUrl = spec.transport || baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
	return buildDiscoveredModel({ ...spec, baseUrl: requestBaseUrl }, "llama.cpp");
}

export function normalizeLiteLLMDiscoveryBaseUrl(baseUrl?: string): string {
	return normalizeOpenAIModelsListBaseUrl(baseUrl ?? "http://localhost:4000/v1");
}

export function normalizeOpenAIModelsListBaseUrl(baseUrl?: string): string {
	const defaultBaseUrl = "http://127.0.0.1:1234/v1";
	const raw = baseUrl || defaultBaseUrl;
	try {
		const parsed = new URL(raw);
		const trimmedPath = parsed.pathname.replace(/\/+$/g, "");
		parsed.pathname = trimmedPath.endsWith("/v1") ? trimmedPath || "/v1" : `${trimmedPath}/v1`;
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return raw;
	}
}

/**
 * Bare-shape discovery root: the configured base URL with trailing slashes
 * trimmed and any query/hash dropped. Unlike
 * {@link normalizeOpenAIModelsListBaseUrl} it never appends `/v1` — the
 * configured URL is the full OpenAI-compatible root (e.g.
 * `https://api.opper.ai/v3/compat`), and injecting `/v1` would point discovery
 * at a different endpoint than chat. Query strings are stripped exactly like
 * the default normalizer does: chat appends `/chat/completions` to the base
 * string, so a retained query would corrupt the inference URL.
 */
export function normalizeBareDiscoveryBaseUrl(baseUrl: string | undefined): string {
	const raw = baseUrl || "http://127.0.0.1:1234";
	try {
		const parsed = new URL(raw);
		parsed.search = "";
		parsed.hash = "";
		return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/g, "")}`;
	} catch {
		return raw.replace(/\/+$/g, "");
	}
}

/**
 * Build the `/models` discovery URL by appending to the parsed pathname so
 * query parameters survive (`https://host/root?token=x` must become
 * `https://host/root/models?token=x`, not `https://host/root?token=x/models`).
 */
function appendModelsPath(baseUrl: string): string {
	try {
		const url = new URL(baseUrl);
		url.pathname = `${url.pathname.replace(/\/+$/g, "")}/models`;
		return url.toString();
	} catch {
		return `${baseUrl}/models`;
	}
}

function normalizeOllamaBaseUrl(baseUrl?: string): string {
	const raw = baseUrl || DEFAULT_OLLAMA_BASE_URL;
	try {
		const parsed = new URL(raw);
		return `${parsed.protocol}//${parsed.host}`;
	} catch {
		return DEFAULT_OLLAMA_BASE_URL;
	}
}
