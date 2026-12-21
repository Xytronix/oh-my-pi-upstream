import { type } from "@oh-my-pi/omptype";
import { resolveModelPolicy } from "../compat/resolve";
import { Effort, THINKING_EFFORTS } from "../effort";
import type {
	Api,
	FetchImpl,
	ModelCost,
	ModelSpec,
	OpenAICompat,
	Provider,
	PublishedModelMetadata,
	TokenCostLeg,
} from "../types";
import { discoveryFetch, isRecord, toPositiveNumber } from "../utils";
import { wirePricingToModelCost, wireRowToPublishedMetadata } from "../wire/models-list";
import { type GatewayHeaderOptions, isBifrostGateway, withGatewayRequestHeaders } from "../wire/bifrost";

/** Published discovery fields only; undefined is a gap, while false, valid zero prices/metadata, and [] are authoritative. */
export interface DiscoveryCatalogMetadata {
	name?: string;
	description?: string;
	contextWindow?: number;
	maxTokens?: number;
	maxInputTokens?: number;
	input?: ("text" | "image" | "audio")[];
	cost?: ModelCost;
	publishedMetadata?: PublishedModelMetadata;
	reasoning?: boolean;
	supportsTools?: boolean;
	efforts?: readonly Effort[];
	defaultEffort?: Effort;
	mandatory?: boolean;
}

const kDiscoveryMetadata = Symbol("catalog.discoveryMetadata");
type TaggedDiscoveryModel<TApi extends Api> = ModelSpec<TApi> & { [kDiscoveryMetadata]?: DiscoveryCatalogMetadata };
const PRICE_LEGS: readonly TokenCostLeg[] = ["input", "output", "cacheRead", "cacheWrite"];

/** Runtime token caps are positive finite values; published zero/unavailable caps remain gaps. */
function publishedTokenLimit(...values: unknown[]): number | undefined {
	for (const value of values) {
		const limit = toPositiveNumber(value, null);
		// A token limit is a whole count; a fractional one is malformed, not a tiny window.
		if (limit !== null && Number.isSafeInteger(limit)) return limit;
	}
	return undefined;
}

function publishedBoolean(...values: unknown[]): boolean | undefined {
	for (const value of values) {
		if (typeof value === "boolean") return value;
		if (value === "true" || value === "false") return value === "true";
	}
	return undefined;
}

/** Decode the shared wire vocabulary without manufacturing capability defaults. */
export function readDiscoveryCatalogMetadata(row: Record<string, unknown>): DiscoveryCatalogMetadata {
	let publishedMetadata = wireRowToPublishedMetadata(row);
	const architecture = isRecord(row.architecture) ? row.architecture : undefined;
	const modalities = isRecord(row.modalities) ? row.modalities : undefined;
	const limit = isRecord(row.limit) ? row.limit : undefined;
	const limits = isRecord(row.limits) ? row.limits : undefined;
	const capabilities = isRecord(row.capabilities) ? row.capabilities : undefined;
	const supportsEffort = publishedBoolean(row.supports_reasoning_effort);
	const parameters = Array.isArray(row.supported_parameters)
		? row.supported_parameters
				.filter((value): value is string => typeof value === "string")
				.map(value => value.toLowerCase())
		: undefined;
	const options = Array.isArray(row.reasoning_options)
		? row.reasoning_options.find(option => isRecord(option) && option.type === "effort")
		: undefined;
	const nativeEfforts = Array.isArray(row.reasoning_efforts)
		? row.reasoning_efforts
		: Array.isArray(row.reasoning_effort_support_list)
			? row.reasoning_effort_support_list
			: Array.isArray(row.thinking)
				? row.thinking
				: undefined;
	const nativeValues = nativeEfforts?.map(value => (isRecord(value) ? (value.value ?? value.id) : value));
	const values = nativeValues ?? (isRecord(options) && Array.isArray(options.values) ? options.values : undefined);
	const tokens = THINKING_EFFORTS.filter(effort => parameters?.includes(`reasoning_effort:${effort}`));
	const efforts =
		supportsEffort === false
			? []
			: (publishedMetadata?.reasoning?.supportedEfforts ??
				(values !== undefined
					? THINKING_EFFORTS.filter(effort => values.includes(effort))
					: tokens.length > 0
						? tokens
						: // A parameter list naming no reasoning control vetoes effort; one naming any leaves it unknown.
							parameters !== undefined &&
							  !["reasoning_effort", "effort", "reasoning", "include_reasoning"].some(name =>
									parameters.includes(name),
							  )
							? []
							: undefined));
	const inputs = [row.input, architecture?.input_modalities, row.input_modalities, modalities?.input].find(
		Array.isArray,
	);
	const input =
		inputs === undefined
			? undefined
			: [...new Set(inputs.filter((value): value is "text" | "image" => value === "text" || value === "image"))];
	const name = [row.display_name, row.name].find(
		(value): value is string => typeof value === "string" && value.trim() !== "",
	);
	const description = typeof row.description === "string" ? row.description : undefined;
	const contextWindow = publishedTokenLimit(
		row.context_length,
		row.context_window,
		row.max_model_len,
		limit?.context,
		limits?.context_length,
		limits?.context_window,
		publishedMetadata?.topProvider?.contextLength,
		row.max_input_tokens,
	);
	const maxTokens = publishedTokenLimit(
		row.max_output_tokens,
		row.max_completion_tokens,
		row.max_tokens,
		row.max_output_length,
		limit?.output,
		limits?.max_output_tokens,
		limits?.max_completion_tokens,
		limits?.max_tokens,
		publishedMetadata?.topProvider?.maxCompletionTokens,
		publishedMetadata?.perRequestLimits?.completionTokens,
	);
	const maxInputTokens = publishedTokenLimit(
		row.max_input_tokens,
		limit?.input,
		limits?.max_input_tokens,
		publishedMetadata?.perRequestLimits?.promptTokens,
	);
	const cost = wirePricingToModelCost(row.pricing);
	const reasoning =
		publishedBoolean(row.reasoning, row.supports_reasoning, capabilities?.reasoning) ??
		(publishedMetadata?.reasoning !== undefined ||
		supportsEffort === true ||
		(efforts?.length ?? 0) > 0 ||
		parameters?.some(parameter => parameter === "reasoning" || parameter.startsWith("reasoning_effort"))
			? true
			: undefined);
	const supportsTools =
		publishedBoolean(row.supports_tools, row.tool_call, capabilities?.tools) ??
		(parameters === undefined ? undefined : parameters.includes("tools"));
	const declaredDefault = nativeEfforts?.find(value => isRecord(value) && value.default === true);
	const nativeDefault =
		THINKING_EFFORTS.find(effort => effort === row.reasoning_effort) ??
		(isRecord(declaredDefault)
			? THINKING_EFFORTS.find(effort => effort === (declaredDefault.value ?? declaredDefault.id))
			: undefined);
	const defaultEffort = publishedMetadata?.reasoning?.defaultEffort ?? nativeDefault;
	const mandatory = publishedMetadata?.reasoning?.mandatory;
	if (nativeEfforts !== undefined || supportsEffort !== undefined || nativeDefault !== undefined) {
		publishedMetadata = {
			...publishedMetadata,
			reasoning: {
				...publishedMetadata?.reasoning,
				...(efforts !== undefined && { supportedEfforts: efforts }),
				...(defaultEffort !== undefined && { defaultEffort }),
			},
		};
	}
	return {
		...(name !== undefined && { name }),
		...(description !== undefined && { description }),
		...(contextWindow !== undefined && { contextWindow }),
		...(maxTokens !== undefined && { maxTokens }),
		...(maxInputTokens !== undefined && { maxInputTokens }),
		...(input !== undefined && { input }),
		...(cost !== undefined && { cost }),
		...(publishedMetadata !== undefined && { publishedMetadata }),
		...(reasoning !== undefined && { reasoning }),
		...(supportsTools !== undefined && { supportsTools }),
		...(efforts !== undefined && { efforts }),
		...(defaultEffort !== undefined && { defaultEffort }),
		...(mandatory !== undefined && { mandatory }),
	};
}

/** Arrays and scalars are indivisible published values; nested records fill only missing fields. */
function mergePublishedRecords(first: Record<string, unknown>, next: Record<string, unknown>): Record<string, unknown> {
	const result = { ...first };
	for (const [key, value] of Object.entries(next)) {
		if (value === undefined) continue;
		const previous = result[key];
		if (previous === undefined) result[key] = value;
		else if (isRecord(previous) && isRecord(value)) result[key] = mergePublishedRecords(previous, value);
	}
	return result;
}

function mergePublishedCosts(sources: readonly ModelCost[]): ModelCost | undefined {
	if (sources.length === 0) return undefined;
	const result: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const unknownLegs = new Set(PRICE_LEGS);
	for (const source of sources) {
		for (const leg of PRICE_LEGS) {
			if (!unknownLegs.has(leg) || source.unknown === true || source.unknownLegs?.includes(leg)) continue;
			result[leg] = source[leg];
			unknownLegs.delete(leg);
		}
		const {
			input: _input,
			output: _output,
			cacheRead: _read,
			cacheWrite: _write,
			unknown: _unknown,
			unknownLegs: _legs,
			...extra
		} = source;
		Object.assign(result, mergePublishedRecords(result as unknown as Record<string, unknown>, extra));
	}
	if (unknownLegs.size > 0) result.unknownLegs = [...unknownLegs];
	if (unknownLegs.size === PRICE_LEGS.length) result.unknown = true;
	return result;
}

/** First-defined precedence, including each quoted price leg and each nested descriptive field. */
export function mergeDiscoveryCatalogMetadata(
	...sources: (DiscoveryCatalogMetadata | undefined)[]
): DiscoveryCatalogMetadata {
	let result: Record<string, unknown> = {};
	const costs: ModelCost[] = [];
	for (const source of sources) {
		if (!source) continue;
		const { cost, ...fields } = source;
		result = mergePublishedRecords(result, fields);
		if (cost !== undefined) costs.push(cost);
	}
	const cost = mergePublishedCosts(costs);
	return { ...result, ...(cost !== undefined && { cost }) };
}

/** The symbol survives mapper spreads but is never serialized into a model cache. */
export function discoveryMetadataFromModel<TApi extends Api>(model: ModelSpec<TApi>): DiscoveryCatalogMetadata {
	const tagged = (model as TaggedDiscoveryModel<TApi>)[kDiscoveryMetadata];
	if (tagged !== undefined) return tagged;
	return {
		...(model.name !== model.id && { name: model.name }),
		...(model.description !== undefined && { description: model.description }),
		...(model.contextWindow !== null && { contextWindow: model.contextWindow }),
		...(model.maxTokens !== null && { maxTokens: model.maxTokens }),
		...(model.maxInputTokens !== undefined && { maxInputTokens: model.maxInputTokens }),
		input: model.input,
		cost: model.cost,
		reasoning: model.reasoning,
		...(model.supportsTools !== undefined && { supportsTools: model.supportsTools }),
		...(model.publishedMetadata !== undefined && { publishedMetadata: model.publishedMetadata }),
		...(model.thinking !== undefined && {
			efforts: model.thinking.efforts,
			defaultEffort: model.thinking.defaultLevel,
			mandatory: model.thinking.requiresEffort,
		}),
	};
}

/** Distinguish missing tier/control data from a published negative without inventing verified tiers. */
export function discoveryReasoningEffortSupport(
	metadata: DiscoveryCatalogMetadata,
	explicitWireVeto = false,
): "unknown" | "supported" | "unsupported" {
	const efforts = metadata.efforts ?? metadata.publishedMetadata?.reasoning?.supportedEfforts;
	if (explicitWireVeto || metadata.reasoning === false || (efforts !== undefined && efforts.length === 0))
		return "unsupported";
	return efforts !== undefined ? "supported" : "unknown";
}

/** Apply published metadata only; manual unverified choices belong to a transient request model, not this catalog. */
export function applyDiscoveryCatalogMetadata<TApi extends Api>(
	model: ModelSpec<TApi>,
	metadata: DiscoveryCatalogMetadata,
	finalizeUnknownEfforts = true,
): ModelSpec<TApi> {
	const { efforts: flatEfforts, defaultEffort: flatDefaultEffort, mandatory: flatMandatory, ...fields } = metadata;
	const efforts = flatEfforts ?? metadata.publishedMetadata?.reasoning?.supportedEfforts;
	const defaultEffort = flatDefaultEffort ?? metadata.publishedMetadata?.reasoning?.defaultEffort;
	const mandatory = flatMandatory ?? metadata.publishedMetadata?.reasoning?.mandatory;
	const result = { ...model, ...fields, [kDiscoveryMetadata]: metadata } as TaggedDiscoveryModel<TApi>;
	const compat = { ...model.compat } as OpenAICompat;
	if (efforts !== undefined || metadata.reasoning === false || finalizeUnknownEfforts) {
		const support = discoveryReasoningEffortSupport(
			metadata,
			compat.supportsReasoningEffort === false ||
				compat.omitReasoningEffort === true ||
				compat.supportsReasoningParams === false,
		);
		result.reasoningEffortSupport = support;
		compat.trustExplicitThinkingOnly = true;
		if (support !== "supported") {
			delete result.thinking;
			if (support === "unsupported") {
				compat.supportsReasoningEffort = false;
				compat.omitReasoningEffort = true;
				delete compat.reasoningEffortMap;
			}
		} else {
			compat.supportsReasoningEffort = true;
			compat.omitReasoningEffort = false;
			result.reasoning = metadata.reasoning ?? true;
			result.thinking = {
				...model.thinking,
				// Published tiers replace the ladder only; the API-specific control stays rule-derived.
				mode:
					model.thinking?.mode ??
					resolveModelPolicy({
						...model,
						reasoning: true,
						reasoningEffortSupport: undefined,
						thinking: undefined,
						compat: { ...compat, trustExplicitThinkingOnly: false } as ModelSpec<TApi>["compat"],
					}).thinking?.mode ??
					"effort",
				efforts: [...efforts!],
				...(defaultEffort !== undefined && efforts!.includes(defaultEffort) && { defaultLevel: defaultEffort }),
				...(mandatory !== undefined && { requiresEffort: mandatory }),
			};
			if (
				result.thinking.defaultLevel !== undefined &&
				!result.thinking.efforts.includes(result.thinking.defaultLevel)
			) {
				delete result.thinking.defaultLevel;
			}
		}
		result.compat = compat as ModelSpec<TApi>["compat"];
	}
	return result;
}

const MODELS_PATH = "/models";

/**
 * Default hard deadline applied to an OpenAI-compatible `/models` probe when
 * the caller supplies neither an `AbortSignal` nor an explicit `timeoutMs`.
 *
 * Built-in provider model managers (openrouter, xAI, DeepSeek, …) call
 * {@link fetchOpenAICompatibleModels} with no timeout, so without this bound a
 * stalled endpoint left the request pending forever and blocked startup's
 * awaited `resolveModelDiscoveryFallback` discovery pass indefinitely
 * (issue #8315). 10s matches the coding-agent's remote-discovery budget.
 */
export const DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS = 10_000;

/**
 * Uses a cancellable timer rather than the native abort-timeout helper so
 * successful fast discovery requests do not leave armed timeout signals for
 * concurrent GC to trip over later.
 */
export async function withOpenAICompatibleDiscoveryTimeout<T>(
	timeoutMs: number,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
		timeoutMs,
	);
	try {
		return await run(controller.signal);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Minimal OpenAI-style model entry shape consumed by discovery.
 *
 * Providers may return additional fields; this type only captures
 * fields that are useful for generic normalization.
 */
export interface OpenAICompatibleModelRecord {
	id?: unknown;
	name?: unknown;
	object?: unknown;
	owned_by?: unknown;
	[key: string]: unknown;
}

/**
 * Tolerant envelope for OpenAI-compatible `/models` responses.
 *
 * Common providers return `{ data: [...] }`, but variants such as
 * `{ models: [...] }`, `{ result: [...] }`, or direct arrays are also
 * accepted during extraction.
 */
export interface OpenAICompatibleModelsEnvelope {
	data?: unknown;
	models?: unknown;
	result?: unknown;
	items?: unknown;
	[key: string]: unknown;
}

const openAICompatibleModelRecordSchema = type({
	id: "string >= 1",
	"name?": "string | null",
	"object?": "unknown",
	"owned_by?": "unknown",
});

const openAICompatibleModelsEnvelopeSchema = type({
	"data?": "unknown",
	"models?": "unknown",
	"result?": "unknown",
	"items?": "unknown",
});

const openAICompatibleModelsPayloadSchema = type("unknown[]").or(openAICompatibleModelsEnvelopeSchema);

type ParsedOpenAICompatibleModelRecord = typeof openAICompatibleModelRecordSchema.infer;
/**
 * Context passed to custom OpenAI-compatible model mappers.
 */
export interface OpenAICompatibleModelMapperContext<TApi extends Api> {
	api: TApi;
	provider: Provider;
	baseUrl: string;
}

/**
 * Options for fetching and normalizing OpenAI-compatible `/models` catalogs.
 */
export interface FetchOpenAICompatibleModelsOptions<TApi extends Api> {
	/** API type assigned to normalized models. */
	api: TApi;
	/** Provider id assigned to normalized models. */
	provider: Provider;
	providerType?: string;
	gateway?: "bifrost";
	/** Provider base URL used for both fetch and normalized model records. */
	baseUrl: string;
	/** Optional bearer token for Authorization header. */
	apiKey?: string;
	/** Retry a rejected bearer against a public catalog without credentials (only on HTTP 401). */
	retryWithoutApiKeyOnUnauthorized?: boolean;
	/** Throw a diagnostic instead of returning `null` on a transport or protocol failure. */
	throwOnError?: boolean;
	/** Additional request headers. */
	headers?: Record<string, string>;
	/** Query parameters appended to the `/models` probe (e.g. OpenRouter's `output_modalities` roster filter). */
	query?: Record<string, string>;
	/** Optional AbortSignal for request cancellation; caller owns its lifecycle. */
	signal?: AbortSignal;
	/**
	 * Optional cancellable request timeout used when `signal` is omitted.
	 * Defaults to {@link DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS} so a
	 * stalled endpoint can never hang discovery indefinitely.
	 */
	timeoutMs?: number;
	/** Optional fetch implementation override for testing/custom runtimes. */
	fetch?: FetchImpl;
	/**
	 * Optional post-normalization filter.
	 * Return false to skip a model.
	 */
	filterModel?: (entry: OpenAICompatibleModelRecord, model: ModelSpec<TApi>) => boolean;
	/**
	 * Optional mapper override for provider-specific quirks.
	 * Return null to skip a model.
	 */
	mapModel?: (
		entry: OpenAICompatibleModelRecord,
		defaults: ModelSpec<TApi>,
		context: OpenAICompatibleModelMapperContext<TApi>,
	) => ModelSpec<TApi> | null;
}

/**
 * Fetches and normalizes an OpenAI-compatible `/models` catalog.
 *
 * Returns `null` on transport/protocol failures unless `throwOnError` is set.
 * Returns `[]` only when the endpoint responds successfully with no usable models.
 */
export async function fetchOpenAICompatibleModels<TApi extends Api>(
	options: FetchOpenAICompatibleModelsOptions<TApi>,
): Promise<ModelSpec<TApi>[] | null> {
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	const fail = (message: string, cause?: unknown): null => {
		if (options.throwOnError) {
			const host = URL.parse(baseUrl)?.host;
			throw new Error(host ? `${host}: ${message}` : message, { cause });
		}
		return null;
	};
	if (!baseUrl) {
		return fail("Missing base URL for /models");
	}

	const requestHeaders: Record<string, string> = {
		Accept: "application/json",
		...options.headers,
	};
	if (options.apiKey) {
		requestHeaders.Authorization = `Bearer ${options.apiKey}`;
	}

	const fetchImpl = discoveryFetch(options.fetch);
	const query = options.query ? `?${new URLSearchParams(options.query)}` : "";
	const modelsUrl = `${baseUrl}${MODELS_PATH}${query}`;
	const failRequest = (signal: AbortSignal | undefined, message: string, cause: unknown): null => {
		if (signal?.aborted) {
			const timedOut = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
			return fail(timedOut ? "GET /models timed out" : "GET /models was aborted", cause);
		}
		return fail(message, cause);
	};
	const fetchPayload = async (signal?: AbortSignal): Promise<unknown | null> => {
		let response: Response;
		try {
			const gatewayContext: GatewayHeaderOptions = {
				provider: options.provider,
				providerType: options.providerType,
				gateway: options.gateway,
				baseUrl,
				requestPurpose: "discovery",
			};
			response = await fetchImpl(
				modelsUrl,
				withGatewayRequestHeaders(modelsUrl, { method: "GET", headers: requestHeaders, signal }, gatewayContext),
			);
			if (response.status === 401 && options.apiKey && options.retryWithoutApiKeyOnUnauthorized) {
				const anonymousHeaders = { ...requestHeaders };
				delete anonymousHeaders.Authorization;
				response = await fetchImpl(
					modelsUrl,
					withGatewayRequestHeaders(
						modelsUrl,
						{ method: "GET", headers: anonymousHeaders, signal },
						gatewayContext,
					),
				);
			}
		} catch (error) {
			return failRequest(signal, "Could not reach /models", error);
		}

		if (!response.ok) {
			return fail(`GET /models returned HTTP ${response.status}`);
		}

		try {
			const payload: unknown = await response.json();
			if (payload !== null) return payload;
		} catch (error) {
			return failRequest(signal, "GET /models returned invalid JSON", error);
		}
		return fail("GET /models returned no model list");
	};
	const payload =
		options.signal !== undefined
			? await fetchPayload(options.signal)
			: await withOpenAICompatibleDiscoveryTimeout(
					options.timeoutMs ?? DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS,
					fetchPayload,
				);
	if (payload === null) {
		return null;
	}

	const entries = extractModelEntries(payload);
	if (entries === null) {
		return fail("GET /models returned no model list");
	}

	const context: OpenAICompatibleModelMapperContext<TApi> = {
		api: options.api,
		provider: options.provider,
		baseUrl,
	};

	const deduped = new Map<string, ModelSpec<TApi>>();
	for (const entry of entries) {
		const metadata = readDiscoveryCatalogMetadata(entry);
		const defaults = applyDiscoveryCatalogMetadata<TApi>(
			{
				id: entry.id,
				name: entry.id,
				api: options.api,
				provider: options.provider,
				...(options.providerType !== undefined ? { providerType: options.providerType } : {}),
				...(isBifrostGateway(options) ? { gateway: "bifrost" as const } : {}),
				baseUrl,
				// No capability evidence by default; published metadata below supplies it.
				reasoning: undefined,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true },
				contextWindow: null,
				maxTokens: null,
			},
			metadata,
			false,
		);

		// `mapModel` returning null skips the entry (documented contract); only a
		// missing mapper falls back to the defaults.
		const mapped = options.mapModel ? options.mapModel(entry, defaults, context) : defaults;
		if (!mapped || typeof mapped.id !== "string" || mapped.id.length === 0) {
			continue;
		}
		if (options.filterModel && !options.filterModel(entry, mapped)) {
			continue;
		}
		deduped.set(mapped.id, mapped);
	}

	return Array.from(deduped.values()).sort((left, right) => left.id.localeCompare(right.id));
}

function normalizeBaseUrl(baseUrl: string): string {
	const trimmed = baseUrl.trim();
	if (!trimmed) {
		return "";
	}
	return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

function extractModelEntries(payload: unknown): ParsedOpenAICompatibleModelRecord[] | null {
	return extractModelEntriesFromNode(payload);
}

function extractModelEntriesFromNode(node: unknown): ParsedOpenAICompatibleModelRecord[] | null {
	const parsedPayload = openAICompatibleModelsPayloadSchema(node);
	if (parsedPayload instanceof type.errors) {
		return null;
	}
	if (Array.isArray(parsedPayload)) {
		const parsedEntries = parsedPayload
			.map(entry => openAICompatibleModelRecordSchema(entry))
			.flatMap(entry => (entry instanceof type.errors ? [] : [entry]));
		return parsedEntries;
	}
	for (const candidate of [parsedPayload.data, parsedPayload.models, parsedPayload.result, parsedPayload.items]) {
		if (candidate === undefined) {
			continue;
		}
		const nested = extractModelEntriesFromNode(candidate);
		if (nested !== null) {
			return nested;
		}
	}

	return null;
}
