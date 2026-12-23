/**
 * Native judgment client: the {@link Judge} backend for catalog models whose
 * API answers typed questions directly ({@link isJudgmentApi}).
 *
 * Each judgment API is one wire dialect: TypeSafe's System One route
 * (`POST /v1/systemone`), OpenRouter Decisions (`POST /api/alpha/decisions`,
 * same body), Cloudflare Workers AI (`POST /ai/run/{model}`, same body plus
 * top-level data URL images; `systemone.ts`), SubQ Snap
 * (`POST /v1/systemone`, same body plus `{ mediaType, base64 }` images),
 * Ollama (`POST /v1/systemone`, same body plus bare base64 images),
 * OpenAI Decisions (`POST /v1/decisions`, translated both ways;
 * `openai-decisions.ts`), and Gemini Decisions (`POST /v1beta/decisions`,
 * positional question keys and an `x-goog-api-key` credential;
 * `google-decisions.ts`).
 * Credentials flow through {@link withAuth}, so a stored key rotates on
 * 401/403 exactly like chat providers; transient 429/5xx responses retry with
 * bounded, `retry-after`-aware backoff, except a gateway's 502 that
 * {@link isGatewayCredentialsExhausted}. Endpoints that cap the questions per
 * request (the catalog's `judgment-questions-max`, e.g. OpenJEV at 16) get
 * oversized requests split into chunks under `maxQuestions`, at most
 * {@link CHUNK_PARALLEL} in flight at once.
 *
 * Environment (mirrors the official TypeSafe SDK, for judges built without an
 * explicit model): `TYPESAFE_API_KEY` is resolved by the auth registry
 * (`rules/auth/typesafe.kdl`), `TYPESAFE_BASE_URL` overrides the API root,
 * `TYPESAFE_DEFAULT_MODEL` the model.
 */
import {
	type JudgmentImageInput,
	judgmentImagePatches,
	resolveJudgmentImageInput,
} from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { resolveJudgmentBasePath, resolveJudgmentQuestionsMax } from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import { seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { TYPESAFE_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/discovery";
import type { Api, FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { parseGitHubCopilotApiKey } from "@oh-my-pi/pi-catalog/wire/github-copilot";
import { $env, isRecord, parseImageMetadata, sleepLong, untilAborted } from "@oh-my-pi/pi-utils";
import { type ApiKey, NO_AUTH_SENTINEL, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { validateImageInput } from "../images/shared";
import { resolveCopilotRequestIdentity, resolveGitHubCopilotBaseUrl } from "../providers/github-copilot-headers";
import {
	type GatewayHeaderOptions,
	withGatewayRequestHeaders,
	withInferenceUserAgent,
} from "../providers/inference-headers";
import { redactSensitiveInObject } from "../providers/transform-messages";
import type { ImageContent, Model, Usage } from "../types";
import { getRetryAfterMsFromHeaders } from "../utils/retry-after";
import { googleDecisionsWire } from "./google-decisions";
import { openaiDecisionsWire } from "./openai-decisions";
import { judgmentAssetReferencesFor, validateJudgmentRequest } from "./request";
import {
	liquidWire,
	naceWire,
	ollamaWire,
	openrouterDecisionsWire,
	referencedImageAssets,
	subqWire,
	stencilSystemOneWire,
	typesafeWire,
	workersAiWire,
} from "./systemone";
import {
	type Answer,
	idMap,
	type Judge,
	type JudgeOptions,
	type JudgmentGatewayRoute,
	type JudgmentRequest,
	type JudgmentResult,
	type JudgmentState,
	type Questions,
	tokenUsage,
} from "./types";
import type { JudgmentImageAssets, JudgmentTarget, JudgmentWire } from "./wire";
export type { JudgmentImageAssets } from "./wire";

export const TYPESAFE_PROVIDER = "typesafe";
export const TYPESAFE_DEFAULT_MODEL = "jev-1.13.0";
export const TYPESAFE_MAX_RESPONSE_BYTES = 1024 * 1024;
export const TYPESAFE_RETRYABLE_STATUSES = [408, 429, 500, 502, 503, 504, 529] as const;

/** Rolling native aliases: JEV resolves versioned IDs; Drex may select any nonempty producer. */
export function isTypeSafeModelAlias(model: string): boolean {
	return (
		model === "jev-latest" || model === "jev-preview" || model === "drex-latest" || model.endsWith("/drex-latest")
	);
}

export function typeSafeModelMatches(requested: string, actual: unknown): actual is string {
	if (typeof actual !== "string" || actual.length === 0) return false;
	if (actual === requested) return true;
	if (requested === "drex-latest" || requested.endsWith("/drex-latest")) return true;
	if (isTypeSafeModelAlias(requested)) {
		return /^jev-[0-9]+[.][0-9]+[.][0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/.test(actual);
	}
	if (requested === "~typesafe/jev-latest" || requested === "~typesafe/jev-preview") {
		return /^typesafe\/jev-[0-9]+(?:[.][0-9]+){1,2}(?:[-+][a-zA-Z0-9.-]+)?$/.test(actual);
	}
	if (requested.startsWith("~typesafe/jev-") && actual === requested.slice(1)) return true;
	return isOpenRouterSnapshotOf(requested, actual);
}

/**
 * OpenRouter Decisions answers as the row's dated `canonical_slug`, not the requested id:
 * `perplexity/pplx-decider-v1.3:free` answers as `perplexity/pplx-decider-v1.3-20261112`. The
 * snapshot drops the `:variant` suffix, and a gateway route may prefix the slug (`openrouter/…`).
 * Only that exact `vendor/name-YYYYMMDD` form of the requested slug matches.
 */
function isOpenRouterSnapshotOf(requested: string, actual: string): boolean {
	const snapshot = /^([^/~:]+\/[^/:]+)-\d{8}$/.exec(actual);
	if (!snapshot) return false;
	const slug = requested.replace(/:[^/:]+$/, "");
	return slug === snapshot[1] || slug.endsWith(`/${snapshot[1]}`);
}

/** A native proxy may declare its producer separately from its wire selector. */
export function judgmentResponseModelId(
	model: Pick<Model, "id" | "requestModelId" | "expectedResponseModelId">,
): string {
	return model.expectedResponseModelId ?? model.requestModelId ?? model.id;
}

/**
 * The route a Bifrost gateway reports it served in place of the model `sent`, or `undefined`.
 *
 * Bifrost writes `x-bifrost-routing-info-requested-provider`/`-requested-model` from what the
 * caller sent before routing rules, load balancing or fallbacks ran (the provider is empty for a
 * bare model), and `x-bifrost-routing-info-provider`/`-model` from the attempt that answered. The
 * models differ only when a routing rule rewrote the model or a fallback to another model served
 * the request. A bare id that the gateway merely resolved to a provider, or that fell back to the
 * same model on another provider, keeps its model name and gets no route, so strict validation
 * still catches an unexpected producer behind it. Headers that do not echo `sent` belong to some
 * other request and are ignored.
 */
export function bifrostGatewayRoute(headers: Headers, sent: string): JudgmentGatewayRoute | undefined {
	const requestedModel = headers.get("x-bifrost-routing-info-requested-model");
	const provider = headers.get("x-bifrost-routing-info-provider");
	const model = headers.get("x-bifrost-routing-info-model");
	if (!requestedModel || !provider || !model || model === requestedModel) return undefined;
	const requestedProvider = headers.get("x-bifrost-routing-info-requested-provider");
	if ((requestedProvider ? `${requestedProvider}/${requestedModel}` : requestedModel) !== sent) return undefined;
	return { provider, model };
}

/**
 * Whether a judgment answered as `expected`: the returned model matches it, or matches the model
 * the gateway reported routing the request to instead.
 */
export function judgmentModelMatches(
	expected: string,
	result: { model?: unknown; gatewayRoute?: JudgmentGatewayRoute },
): boolean {
	if (typeSafeModelMatches(expected, result.model)) return true;
	return result.gatewayRoute !== undefined && typeSafeModelMatches(result.gatewayRoute.model, result.model);
}
const JUDGMENT_WIRES = {
	typesafe: typesafeWire,
	"openrouter-decisions": openrouterDecisionsWire,
	"workers-ai-systemone": workersAiWire,
	"openai-decisions": openaiDecisionsWire,
	"google-decisions": googleDecisionsWire,
	"liquid-systemone": liquidWire,
	"nace-systemone": naceWire,
	"ollama-systemone": ollamaWire,
	"subq-systemone": subqWire,
	"stencil-systemone": stencilSystemOneWire,
} as const satisfies Partial<Record<Api, JudgmentWire>>;

/** APIs {@link NativeJudge} can serve. */
export type JudgmentApi = keyof typeof JUDGMENT_WIRES;

/** A judgment API as a user picks it: its display label, the path it appends, and help for its endpoint root. */
export interface JudgmentProtocol {
	api: JudgmentApi;
	label: string;
	path: string;
	rootHelp?: string;
}

/** The protocol entry for one judgment API. */
export function judgmentProtocol(api: JudgmentApi): JudgmentProtocol {
	const { label, path, rootHelp } = JUDGMENT_WIRES[api];
	return rootHelp === undefined ? { api, label, path } : { api, label, path, rootHelp };
}

/** Every judgment API, in {@link JUDGMENT_WIRES} order; adding a wire there is all it takes to list it. */
export const JUDGMENT_PROTOCOLS: readonly JudgmentProtocol[] = (Object.keys(JUDGMENT_WIRES) as JudgmentApi[]).map(
	judgmentProtocol,
);

/** Request path each judgment API appends to its `baseUrl`; `{model}` stands for the wire model id. */
export const JUDGMENT_API_PATHS = Object.fromEntries(
	JUDGMENT_PROTOCOLS.map(protocol => [protocol.api, protocol.path]),
) as Readonly<Record<JudgmentApi, string>>;

/** Whether a catalog API answers judgments natively. */
export function isJudgmentApi(api: Api): api is JudgmentApi {
	return Object.hasOwn(JUDGMENT_WIRES, api);
}

/** The judgment APIs the catalog seeds `provider` with, in seed order. */
export function catalogJudgmentApis(provider: string): JudgmentApi[] {
	const apis = new Set<JudgmentApi>();
	for (const row of seedModels(provider)) if (isJudgmentApi(row.api)) apis.add(row.api);
	return [...apis];
}

/** A default endpoint root for a native judge, and where it came from. */
export interface NativeJudgeRootDefault {
	baseUrl: string;
	/**
	 * `model`: the model's own route; `catalog`: the provider's catalog seed; `route`: another of the provider's
	 * routes on the same protocol; `chat`: the provider's chat root.
	 */
	source: "model" | "catalog" | "route" | "chat";
	/** For `route` and `chat`, the model whose `baseUrl` supplied the root. */
	from?: Model;
}

/**
 * The hosts `provider`'s credentials already go to: the routes of its non-judgment models and its catalog seeds.
 * A native root on any other host sends that provider's key somewhere it is not otherwise used (a gateway key
 * sent to OpenRouter's public API, say). Judgment routes are left out so one misdeclared route cannot vouch
 * for the next.
 */
export function nativeJudgeProviderHosts(provider: string, models: readonly Model[]): string[] {
	const hosts = new Set<string>();
	const routes = models.filter(candidate => candidate.provider === provider && !isJudgmentApi(candidate.api));
	for (const { baseUrl } of [...routes, ...seedModels(provider)]) {
		const host = baseUrl && URL.parse(baseUrl.trim())?.hostname.toLowerCase();
		if (host) hosts.add(host);
	}
	return [...hosts].sort();
}

/** The host of `baseUrl` when it is not one of `providerHosts`; `undefined` when it is, or nothing is known. */
export function nativeJudgeForeignHost(baseUrl: string, providerHosts: readonly string[]): string | undefined {
	const host = URL.parse(baseUrl.trim())?.hostname.toLowerCase();
	return host && providerHosts.length > 0 && !providerHosts.includes(host) ? host : undefined;
}

/**
 * The endpoint root to propose for `api` under `provider`: the model's own root when it already speaks `api`,
 * else the catalog's seed root for that provider and protocol, else another of the provider's routes on `api`
 * served from one of the provider's own hosts, else — for protocols on an OpenAI-compatible root — the `baseUrl`
 * of one of the provider's OpenAI-compatible chat models (`model` first, then `models`).
 * Only roots {@link validateNativeJudgeEndpointRoot} accepts for `requestModelId` are proposed.
 */
export function nativeJudgeRootDefault(
	api: JudgmentApi,
	provider: string,
	models: readonly Model[],
	model?: Model,
	requestModelId: string | undefined = model ? (model.requestModelId ?? model.id) : undefined,
): NativeJudgeRootDefault | undefined {
	const valid = (baseUrl: string | undefined): string | undefined => {
		if (!baseUrl) return undefined;
		try {
			return validateNativeJudgeEndpointRoot(api, baseUrl, requestModelId);
		} catch {
			return undefined;
		}
	};
	if (model?.api === api) {
		const baseUrl = valid(model.baseUrl);
		if (baseUrl) return { baseUrl, source: "model" };
	}
	for (const row of seedModels(provider)) {
		const baseUrl = row.api === api ? valid(row.baseUrl) : undefined;
		if (baseUrl) return { baseUrl, source: "catalog" };
	}
	const hosts = nativeJudgeProviderHosts(provider, models);
	for (const candidate of models) {
		if (candidate.provider !== provider || candidate.api !== api || candidate.id === model?.id) continue;
		const baseUrl = valid(candidate.baseUrl);
		if (baseUrl && !nativeJudgeForeignHost(baseUrl, hosts)) return { baseUrl, source: "route", from: candidate };
	}
	if (!JUDGMENT_WIRES[api].chatRoot) return undefined;
	for (const candidate of model ? [model, ...models] : models) {
		if (candidate.provider !== provider) continue;
		if (candidate.api !== "openai-completions" && candidate.api !== "openai-responses") continue;
		const baseUrl = valid(candidate.baseUrl);
		if (baseUrl) return { baseUrl, source: "chat", from: candidate };
	}
	return undefined;
}

/** A self-contained native route declaration; credentials remain in the provider namespace. */
export interface NativeJudgeRouteDraft {
	provider: string;
	id: string;
	api: JudgmentApi;
	baseUrl: string;
	requestModelId?: string;
	expectedResponseModelId?: string;
}

/** Metadata is durable, but assigning Judge must wait for a successful offline reload. */
export class NativeJudgeRouteSavedError extends Error {
	override readonly name = "NativeJudgeRouteSavedError";
	readonly nativeJudgeRouteSaved = true;
}

const RESERVED_NATIVE_JUDGE_PROVIDER_IDS: Record<string, boolean> = {
	default: true,
	inherit: true,
	prototype: true,
	constructor: true,
	tostring: true,
	tolocalestring: true,
	valueof: true,
	hasownproperty: true,
	isprototypeof: true,
	propertyisenumerable: true,
};

/** Validate a canonical namespace without silently changing which provider owns its credentials. */
export function validateNativeJudgeProviderId(provider: string, existingProviderIds: Iterable<string> = []): string {
	const id = provider.trim();
	if (!/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(id)) {
		throw new Error(
			"Use a lowercase provider ID starting with a letter, with letters, digits, and single hyphens or underscores.",
		);
	}
	if (Object.hasOwn(RESERVED_NATIVE_JUDGE_PROVIDER_IDS, id)) throw new Error("That provider ID is reserved.");
	for (const existing of existingProviderIds) {
		if (existing !== id && existing.trim().toLowerCase() === id) {
			throw new Error("The provider ID collides with an existing provider namespace's capitalization.");
		}
	}
	return id;
}

/** Validate an HTTP(S) root before a wire adapter appends its operation or model path. */
export function validateNativeJudgeEndpointRoot(api: JudgmentApi, baseUrl: string, requestModelId?: string): string {
	if (!isJudgmentApi(api)) throw new Error("Select a supported native judgment protocol.");
	const endpoint = baseUrl.trim().replace(/\/+$/, "");
	let parsed: URL;
	try {
		parsed = new URL(endpoint);
	} catch {
		throw new Error("Enter an explicit HTTP or HTTPS endpoint root for the native judgment protocol.");
	}
	if (!/^https?:\/\/[^/]/i.test(endpoint) || !parsed.hostname || /[\s\u0000-\u001f\u007f\\]/.test(endpoint)) {
		throw new Error("The native endpoint root must use HTTP or HTTPS.");
	}
	if (
		parsed.username ||
		parsed.password ||
		/^https?:\/\/[^/]*@/i.test(endpoint) ||
		endpoint.includes("?") ||
		endpoint.includes("#")
	) {
		throw new Error("The endpoint root must not contain credentials, a query, or a fragment.");
	}
	let pathname: string;
	try {
		pathname = decodeURIComponent(parsed.pathname).replace(/\/+$/, "");
	} catch {
		throw new Error("The native endpoint root contains an invalid URL path.");
	}
	const templatePath = api === "workers-ai-systemone" ? pathname.replaceAll("<account>", "") : pathname;
	if (/[<>{}\s\u0000-\u001f\u007f\\]/.test(templatePath)) {
		throw new Error("Enter an endpoint root, not a templated operation URL.");
	}
	if (
		/\/(?:systemone|decisions)$/i.test(pathname) ||
		(api === "workers-ai-systemone" &&
			(/\/ai\/run\/.+/i.test(pathname) ||
				(!!requestModelId && !pathname.endsWith("/ai/run") && pathname.endsWith(`/${requestModelId}`))))
	) {
		throw new Error("Enter the endpoint root, not the full native judgment operation URL.");
	}
	return endpoint;
}

/** Whether both the native protocol and catalog model support image input. */
export function nativeJudgmentSupportsImages(model: Model): boolean {
	return isJudgmentApi(model.api) && JUDGMENT_WIRES[model.api].images !== undefined && model.input.includes("image");
}

/** Whether `model`'s native wire forwards box questions. Separate images must also satisfy its image policy. */
export function nativeJudgmentSupportsBoxes(model: Model): boolean {
	return isJudgmentApi(model.api) && JUDGMENT_WIRES[model.api].boxes === true;
}

/**
 * Every image bound `model`'s native judgment enforces: its wire's transport limits tightened by the
 * catalog's model bounds. `undefined` when it takes no images. Native APIs reject images outside these
 * rather than resizing them, so callers size images to them first.
 */
export function nativeJudgmentImageBounds(model: Model): JudgmentImageInput | undefined {
	if (!isJudgmentApi(model.api) || !model.input.includes("image")) return undefined;
	const wire = JUDGMENT_WIRES[model.api].images;
	if (wire === undefined) return undefined;
	const catalog = resolveJudgmentImageInput(model);
	return catalog === undefined ? wire : intersectImageInput(wire, catalog);
}

/** Whether `model`'s native judgment API takes these exact images: image support within every {@link nativeJudgmentImageBounds}. */
export function nativeJudgmentAcceptsImages(model: Model, images: readonly ImageContent[]): boolean {
	const bounds = nativeJudgmentImageBounds(model);
	return bounds !== undefined && judgmentImagesWithin(images, bounds);
}

/** Whether `images` fall within every cap and floor of `bounds`. */
export function judgmentImagesWithin(images: readonly ImageContent[], bounds: JudgmentImageInput): boolean {
	return imageLimitViolation(images, bounds) === undefined;
}

/** The bounds both `a` and `b` allow: shared MIME types, the lower of each cap, the higher of each floor. */
function intersectImageInput(a: JudgmentImageInput, b: JudgmentImageInput): JudgmentImageInput {
	const bounds: JudgmentImageInput = {};
	const mimeTypes =
		a.mimeTypes && b.mimeTypes
			? a.mimeTypes.filter(type => b.mimeTypes?.includes(type))
			: (a.mimeTypes ?? b.mimeTypes);
	if (mimeTypes !== undefined) bounds.mimeTypes = mimeTypes;
	for (const cap of ["maxCount", "maxBytes", "maxTotalBytes", "maxPixels", "maxSide", "maxTotalPatches"] as const) {
		const limit = a[cap] === undefined ? b[cap] : b[cap] === undefined ? a[cap] : Math.min(a[cap], b[cap]);
		if (limit !== undefined) bounds[cap] = limit;
	}
	for (const floor of ["minPixels", "minSide"] as const) {
		const limit =
			a[floor] === undefined ? b[floor] : b[floor] === undefined ? a[floor] : Math.max(a[floor], b[floor]);
		if (limit !== undefined) bounds[floor] = limit;
	}
	return bounds;
}

/**
 * Reject images that `model`'s native judgment API cannot take — no image support, an unsupported or
 * unreferenced asset, or a transport or catalog bound exceeded — before any credential or upstream work.
 * @throws {AIError.ValidationError} naming the reason.
 */
export function checkNativeJudgmentImages(
	model: Model,
	request: JudgmentRequest,
	imageAssets?: JudgmentImageAssets,
): void {
	const label = `${model.provider}/${model.id}`;
	if (isJudgmentApi(model.api)) {
		checkJudgmentImages(
			label,
			JUDGMENT_WIRES[model.api],
			model.input.includes("image"),
			request,
			imageAssets,
			resolveJudgmentImageInput(model),
		);
	} else if ((request.images?.length ?? 0) > 0 || Object.keys(imageAssets ?? {}).length > 0) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image inputs`);
	}
}

/**
 * Reject dangling separate-image indexes before any credential or upstream work.
 * Asset-based Box questions are validated by the canonical request boundary.
 * @throws {AIError.ValidationError} naming the question.
 */
export function checkBoxQuestions(request: JudgmentRequest): void {
	const count = request.images?.length ?? 0;
	for (const id in request.questions) {
		const question = request.questions[id];
		if (question.type !== "box" || question.image === undefined) continue;
		if (Number.isInteger(question.image) && question.image >= 0 && question.image < count) continue;
		throw new AIError.ValidationError(
			`judgment: box question "${id}" names image ${question.image}, but the request has ${count} images`,
		);
	}
}

/** `TYPESAFE_BASE_URL` when set, else the public API root; trailing slashes stripped. */
export function typesafeBaseUrl(): string {
	return ($env.TYPESAFE_BASE_URL?.trim() || TYPESAFE_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

/** `TYPESAFE_DEFAULT_MODEL` when set, else {@link TYPESAFE_DEFAULT_MODEL}. */
export function typesafeModel(): string {
	return $env.TYPESAFE_DEFAULT_MODEL?.trim() || TYPESAFE_DEFAULT_MODEL;
}

/** Credential and transport overrides for a judge; see {@link createNativeJudge}. */
export interface NativeJudgeConnection extends Pick<JudgeOptions, "sessionId" | "inferenceSession" | "requestPurpose"> {
	apiKey: ApiKey;
	/** Static headers attached to judgment requests (e.g. proxy routing, gateway auth). */
	headers?: Record<string, string>;
	fetch?: FetchImpl;
	expectedModel?: string;
	/** Require an actual returned producer matching the selected route, on every native API. */
	requireResponseModel?: boolean;
	/** Total operation timeout including credential rotation and retries. */
	timeoutMs?: number;
	/** Total outbound attempts, including credential rotation; defaults to three. */
	maxAttempts?: number;
	maxResponseBytes?: number;
	retryableStatuses?: readonly number[];
	/** Called for each outbound attempt, never with request or credential data. */
	onAttempt?: (attempt: number) => void;
}

export interface NativeJudgeOptions extends NativeJudgeConnection {
	/** Wire dialect; defaults to TypeSafe's own API. */
	api?: JudgmentApi;
	/** Catalog provider reported on results; defaults to {@link TYPESAFE_PROVIDER}. */
	provider?: string;
	/** Defaults to {@link typesafeBaseUrl}. */
	baseUrl?: string;
	/** Set by configured gateway routes, including custom provider aliases. */
	gateway?: "bifrost";
	/** Path between the attempt's base URL and the wire's route (`judgment-base-path`); unset: none. */
	basePath?: string;
	/** Wire model id; defaults to {@link typesafeModel}. */
	model?: string;
	/**
	 * Most questions per request the endpoint accepts, a positive integer; larger
	 * requests are split. Unset: no cap.
	 */
	maxQuestions?: number;
	/**
	 * Whether images are enabled for this judge. `false` disables image input; `true` enables
	 * dialects that require explicit opt-in but cannot enable a wire without image support.
	 */
	supportsImages?: boolean;
	/** Catalog-selected image bounds, applied in addition to the wire's transport constraints. */
	imageInput?: JudgmentImageInput;
	/** Fields merged over every encoded request body (e.g. OpenRouter `provider` routing preferences). */
	extraBody?: Record<string, unknown>;
}

/** Per-call options for {@link NativeJudge.judge}. */
export interface NativeJudgeCallOptions extends JudgeOptions {
	/** Assets keyed by their existing references; wires without asset transport reject them. */
	imageAssets?: JudgmentImageAssets;
	/**
	 * Called before a judgment rejects with usage the provider billed for it: a rejected response's own
	 * usage, or for a split judgment the summed usage of every chunk that answered or was rejected, as
	 * their answers are discarded with the failure. Not called when no response reported usage.
	 */
	onPartialUsage?: (usage: Usage) => void;
	/** Per-attempt gateway identity, including attempts that fail before returning a result. */
	onGatewayRequestId?: (requestId: string) => void;
	/**
	 * Prices one unbilled request's usage in place, given the route a gateway reported serving that
	 * request with. A split judgment calls it once per chunk before summing usage, so each chunk is
	 * priced at the model that actually served it.
	 */
	priceUsage?: (usage: Usage, gatewayRoute: JudgmentGatewayRoute | undefined) => void;
}

/**
 * Non-2xx response from a native judgment API. For a 400, 401, 403 or 502, `code` is the error envelope's `code`
 * or `type` (else the body's top-level `type`, as Bifrost sends) and `detail` its message; other bodies are not read.
 */
export class JudgmentApiError extends AIError.ProviderHttpError {
	override readonly name = "JudgmentApiError";
	readonly detail: string | undefined;

	constructor(message: string, status: number, options?: AIError.ProviderHttpErrorOptions & { detail?: string }) {
		super(message, status, options);
		this.detail = options?.detail;
	}
}

/**
 * Whether `error` is a gateway's 502 `upstream_credentials_exhausted` (Bifrost: every upstream key for
 * the provider and model failed). Retrying cannot succeed until the gateway's keys change.
 */
export function isGatewayCredentialsExhausted(error: unknown): boolean {
	return (
		error instanceof AIError.ProviderHttpError &&
		error.status === 502 &&
		error.code === "upstream_credentials_exhausted"
	);
}

export class NativeJudgeResponseError extends AIError.ProviderResponseError {
	override readonly name = "NativeJudgeResponseError";
	readonly code: "response-too-large" | "invalid-json" | "model-mismatch";

	constructor(code: "response-too-large" | "invalid-json" | "model-mismatch", provider = TYPESAFE_PROVIDER) {
		super(`Native judgment ${code}`, { provider, kind: "envelope" });
		this.code = code;
	}
}

export interface TypeSafeModelCard {
	name: string;
	description?: string;
	release_date?: string;
}

const DEFAULT_TIMEOUT_MS = 10_000;
/** How long a 401/403/502 error body may take to read before the failure is raised without it. */
const ERROR_BODY_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_ATTEMPTS = 3;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 5_000;
/** Chunks of one split judgment in flight at once, so a split never bursts the endpoint unboundedly. */
const CHUNK_PARALLEL = 4;

/** Server retry hints are honored; otherwise exponential backoff is bounded. */
function backoffMs(attempt: number, headers: Headers | undefined): number {
	const hinted = headers === undefined ? undefined : getRetryAfterMsFromHeaders(headers);
	if (hinted !== undefined) return Math.max(0, hinted);
	return Math.min(BACKOFF_BASE_MS * 2 ** attempt, BACKOFF_MAX_MS);
}
/** Check native scalar probabilities and Box geometry without coercion. */
function isAnswerOf(value: unknown, type: Answer["type"]): value is Answer {
	if (!isRecord(value) || value.type !== type) return false;
	// `noul` range is checked by the caller, which names an out-of-range answer as such.
	if (type !== "box") return true;
	if (!isRecord(value.box) || typeof value.confidence !== "number") return false;
	const { top, bottom, left, right } = value.box;
	return (
		[top, bottom, left, right, value.confidence].every(
			coordinate =>
				typeof coordinate === "number" && Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1,
		) &&
		(top as number) < (bottom as number) &&
		(left as number) < (right as number)
	);
}

/** The first documented cap `images` exceed, phrased to follow the backend label; `undefined` when within every cap. */
function imageLimitViolation(images: readonly ImageContent[], limits: JudgmentImageInput): string | undefined {
	if (limits.maxCount !== undefined && images.length > limits.maxCount) {
		return `accepts at most ${limits.maxCount} images, got ${images.length}`;
	}
	let totalBytes = 0;
	let totalPatches = 0;
	const { minPixels, maxPixels, minSide, maxSide, maxTotalPatches } = limits;
	const checkDimensions =
		minPixels !== undefined ||
		maxPixels !== undefined ||
		minSide !== undefined ||
		maxSide !== undefined ||
		maxTotalPatches !== undefined;
	const needsBytes = limits.maxBytes !== undefined || limits.maxTotalBytes !== undefined;
	for (const [index, image] of images.entries()) {
		const mimeType = image.mimeType.toLowerCase();
		if (limits.mimeTypes && !limits.mimeTypes.includes(mimeType)) {
			return `does not accept ${mimeType} images (images[${index}]); use ${limits.mimeTypes.join(", ")}`;
		}
		if (!needsBytes && !checkDimensions) continue;
		const bytes = Buffer.from(image.data, "base64");
		totalBytes += bytes.length;
		if (limits.maxBytes !== undefined && bytes.length > limits.maxBytes) {
			return `accepts images up to ${limits.maxBytes} bytes; images[${index}] is ${bytes.length} bytes`;
		}
		if (!checkDimensions) continue;
		const metadata = parseImageMetadata(bytes);
		if (!metadata?.width || !metadata.height) continue;
		const { width, height } = metadata;
		totalPatches += judgmentImagePatches(width, height);
		const size = `images[${index}] is ${width}x${height}`;
		if (maxPixels !== undefined && width * height > maxPixels)
			return `accepts images up to ${maxPixels} pixels; ${size}`;
		if (minPixels !== undefined && width * height < minPixels) {
			return `accepts images of at least ${minPixels} pixels; ${size}`;
		}
		if (maxSide !== undefined && Math.max(width, height) > maxSide) {
			return `accepts images up to ${maxSide} pixels per side; ${size}`;
		}
		if (minSide !== undefined && Math.min(width, height) < minSide) {
			return `accepts images of at least ${minSide} pixels per side; ${size}`;
		}
	}
	if (limits.maxTotalBytes !== undefined && totalBytes > limits.maxTotalBytes) {
		return `accepts at most ${limits.maxTotalBytes} image bytes per request, got ${totalBytes}`;
	}
	if (maxTotalPatches !== undefined && totalPatches > maxTotalPatches) {
		return `accepts at most ${maxTotalPatches} 32x32 image patches per request, got ${totalPatches}`;
	}
	return undefined;
}

/**
 * Reject images `wire` would refuse: assets on a wire without asset transport, images when they are
 * disabled, an asset `request` never references (TypeSafe refuses those), malformed data, or a
 * documented cap exceeded.
 * @throws {AIError.ValidationError} naming the first problem.
 */
function checkJudgmentImages(
	label: string,
	wire: JudgmentWire,
	imagesEnabled: boolean,
	request: JudgmentRequest,
	imageAssets: JudgmentImageAssets | undefined,
	modelImageInput?: JudgmentImageInput,
): void {
	const assets = Object.values(imageAssets ?? {});
	if ((assets.length > 0 || Object.keys(request.assets ?? {}).length > 0) && wire.supportsImageAssets !== true) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image assets`);
	}
	const images = [...(request.images ?? []), ...assets];
	if (images.length === 0) return;
	if (!imagesEnabled || wire.images === undefined) {
		throw new AIError.ValidationError(`Native judgment backend ${label} does not support image inputs`);
	}
	if (imageAssets !== undefined && assets.length > 0) {
		const referenced = referencedImageAssets(request, imageAssets);
		for (const reference in imageAssets) {
			if (request.assets && Object.hasOwn(request.assets, reference)) {
				throw new AIError.ValidationError(
					`Native judgment backend ${label}: image asset ${JSON.stringify(reference)} was supplied twice`,
				);
			}
			if (Object.hasOwn(referenced, reference)) continue;
			throw new AIError.ValidationError(
				`Native judgment backend ${label}: image asset ${JSON.stringify(reference)} is not referenced in state, instructions, or criteria`,
			);
		}
	}
	for (const image of images) validateImageInput(image);
	for (const limits of [wire.images, modelImageInput]) {
		if (limits === undefined) continue;
		const violation = imageLimitViolation(images, limits);
		if (violation !== undefined) throw new AIError.ValidationError(`Native judgment backend ${label} ${violation}`);
	}
}

export class NativeJudge implements Judge {
	readonly label: string;
	/** True when the selected native wire and model or direct-call option permit image input. */
	readonly supportsImages?: boolean;
	readonly api: JudgmentApi;
	readonly provider: string;
	/** Wire model id sent with every request. */
	readonly model: string;
	readonly expectedModel: string;
	readonly baseUrl: string;
	readonly #wire: JudgmentWire;
	readonly #basePath: string;
	readonly #apiKey: ApiKey;
	readonly #headers: Record<string, string> | undefined;
	readonly #gatewayOptions: GatewayHeaderOptions;
	readonly #fetch: FetchImpl;
	readonly #timeoutMs: number;
	readonly #requireResponseModel: boolean;
	readonly #maxAttempts: number;
	readonly #maxResponseBytes: number;
	readonly #retryableStatuses: ReadonlySet<number>;
	readonly #onAttempt: ((attempt: number) => void) | undefined;
	readonly #maxQuestions: number | undefined;
	readonly #imageInput: JudgmentImageInput | undefined;
	readonly #extraBody: Record<string, unknown> | undefined;

	constructor(options: NativeJudgeOptions) {
		this.#apiKey = options.apiKey;
		this.api = options.api ?? TYPESAFE_PROVIDER;
		this.#wire = JUDGMENT_WIRES[this.api];
		this.provider = options.provider ?? TYPESAFE_PROVIDER;
		this.baseUrl = (options.baseUrl ?? typesafeBaseUrl()).replace(/\/+$/, "");
		this.#basePath = options.basePath ?? "";
		this.model = options.model ?? typesafeModel();
		this.expectedModel = options.expectedModel ?? this.model;
		this.#headers = options.headers;
		this.#gatewayOptions = {
			provider: this.provider,
			baseUrl: this.baseUrl,
			gateway: options.gateway,
			sessionId: options.sessionId,
			inferenceSession: options.inferenceSession,
			requestPurpose: options.requestPurpose ?? "judge",
		};
		this.#fetch = options.fetch ?? fetch;
		this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		this.#requireResponseModel = options.requireResponseModel ?? false;
		this.#maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		this.#maxResponseBytes = options.maxResponseBytes ?? TYPESAFE_MAX_RESPONSE_BYTES;
		this.#retryableStatuses = new Set(options.retryableStatuses ?? TYPESAFE_RETRYABLE_STATUSES);
		this.#onAttempt = options.onAttempt;
		for (const value of [this.#timeoutMs, this.#maxAttempts, this.#maxResponseBytes]) {
			if (!Number.isSafeInteger(value) || value <= 0) {
				throw new AIError.ConfigurationError("Native judgment limits must be positive safe integers");
			}
		}
		for (const status of this.#retryableStatuses) {
			if (!Number.isInteger(status) || status < 100 || status > 599) {
				throw new AIError.ConfigurationError("Native judgment retryable statuses must be HTTP status codes");
			}
		}
		if (options.maxQuestions !== undefined && !(Number.isInteger(options.maxQuestions) && options.maxQuestions > 0)) {
			throw new RangeError(`NativeJudge maxQuestions must be a positive integer, got ${options.maxQuestions}`);
		}
		this.#maxQuestions = options.maxQuestions;
		this.#imageInput = options.imageInput;
		this.#extraBody = options.extraBody;
		const optedIntoImages = options.supportsImages ?? this.#wire.imagesRequireOptIn !== true;
		if (this.#wire.images !== undefined && optedIntoImages) this.supportsImages = true;
		this.label = `${this.provider}/${this.model}`;
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options?: NativeJudgeCallOptions,
	): Promise<JudgmentResult<Q>> {
		validateJudgmentRequest(request);
		// The state goes to the wire as is, past the message transforms that redact chat requests.
		const redacted = redactSensitiveInObject(request.state);
		if (redacted.changed) request = { ...request, state: redacted.result as JudgmentState };
		checkJudgmentImages(
			this.label,
			this.#wire,
			this.supportsImages === true,
			request,
			options?.imageAssets,
			this.#imageInput,
		);
		checkBoxQuestions(request);
		if (this.#wire.boxes !== true) {
			for (const id in request.questions) {
				if (request.questions[id].type !== "box") continue;
				throw new AIError.ValidationError(`Native judgment backend ${this.label} does not answer box questions`);
			}
		}
		const ids = Object.keys(request.questions);
		const cap = this.#maxQuestions;
		if (cap !== undefined && ids.length > cap) return this.#judgeChunked(request, ids, cap, options);
		return this.#judgeOnce(request, options);
	}

	async listModels(signal?: AbortSignal): Promise<TypeSafeModelCard[]> {
		if (this.api !== "typesafe") {
			throw new AIError.ConfigurationError(`${this.label} does not support TypeSafe model listing`);
		}
		const { payload } = await this.#request(
			key => ({ url: `${this.baseUrl}/v1/models`, token: key }),
			"GET",
			undefined,
			signal,
		);
		if (!isRecord(payload) || !Array.isArray(payload.models)) {
			throw new AIError.ProviderResponseError(`${this.label} returned an invalid model list`, {
				provider: this.provider,
				kind: "envelope",
			});
		}
		const models: TypeSafeModelCard[] = [];
		for (const model of payload.models) {
			if (!isRecord(model) || typeof model.name !== "string") {
				throw new AIError.ProviderResponseError(`${this.label} returned an invalid model list`, {
					provider: this.provider,
					kind: "envelope",
				});
			}
			models.push({
				name: model.name,
				...(typeof model.description === "string" ? { description: model.description } : {}),
				...(typeof model.release_date === "string" ? { release_date: model.release_date } : {}),
			});
		}
		return models;
	}

	/** Effective image detail for cache identity after applying this wire's forwarding behavior. */
	effectiveImageDetail(detail: ImageContent["detail"]): ImageContent["detail"] {
		return this.#wire.ignoresImageDetail ? undefined : detail;
	}

	/**
	 * Answer `request` in requests of at most `cap` questions each, {@link CHUNK_PARALLEL} at a time;
	 * answers merge and usage sums. The first failing chunk aborts its in-flight siblings and stops
	 * dispatch, so a doomed judgment stops spending; once every chunk settles, the usage of those that
	 * answered or were rejected goes to `onPartialUsage` before the judgment rejects.
	 */
	async #judgeChunked<Q extends Questions>(
		request: JudgmentRequest<Q>,
		ids: string[],
		cap: number,
		options: NativeJudgeCallOptions | undefined,
	): Promise<JudgmentResult<Q>> {
		const chunks: Questions[] = [];
		for (let start = 0; start < ids.length; start += cap) {
			const questions: Questions = idMap();
			for (const id of ids.slice(start, start + cap)) questions[id] = request.questions[id];
			chunks.push(questions);
		}
		const failed = new AbortController();
		const signal = options?.signal ? AbortSignal.any([options.signal, failed.signal]) : failed.signal;
		const imageAssets = options?.imageAssets;
		const assetReferences = new Set([...Object.keys(request.assets ?? {}), ...Object.keys(imageAssets ?? {})]);
		const results: JudgmentResult[] = [];
		const rejected: Usage[] = [];
		let next = 0;
		const drain = async (): Promise<void> => {
			while (next < chunks.length && !signal.aborted) {
				const index = next++;
				const questions = chunks[index];
				// Resolve both maps together: a whole reference wins over an overlapping substring.
				const references = judgmentAssetReferencesFor(request, questions, assetReferences);
				const canonicalAssets = Object.entries(request.assets ?? {}).filter(([reference]) =>
					references.has(reference),
				);
				const chunk = {
					...request,
					questions,
					assets: canonicalAssets.length ? Object.fromEntries(canonicalAssets) : undefined,
				};
				// TypeSafe refuses unreferenced assets: carry only those this chunk or its state uses.
				const chunkAssets =
					imageAssets === undefined
						? undefined
						: Object.fromEntries(Object.entries(imageAssets).filter(([reference]) => references.has(reference)));
				try {
					results[index] = await this.#judgeOnce(chunk, {
						...options,
						signal,
						imageAssets: chunkAssets,
						// A rejected chunk's billed usage joins the partial sum instead of reaching the caller alone.
						onPartialUsage: usage => rejected.push(usage),
					});
				} catch (error) {
					failed.abort(error);
					throw error;
				}
			}
		};
		// Settle every worker, not just the first failure, so no sibling's billed result goes uncounted.
		await Promise.allSettled(Array.from({ length: Math.min(CHUNK_PARALLEL, chunks.length) }, drain));
		const answers: Record<string, Answer> = idMap();
		let settled = 0;
		let input = 0;
		let output = 0;
		let cost = 0;
		for (const result of results) {
			if (result === undefined) continue;
			settled++;
			Object.assign(answers, result.answers);
			input += result.usage.input;
			output += result.usage.output;
			cost += result.usage.cost.total;
		}
		for (const usage of rejected) {
			input += usage.input;
			output += usage.output;
			cost += usage.cost.total;
		}
		// Every chunk failure aborts `failed`, so `signal` carries the first failure or the caller's abort.
		if (signal.aborted) {
			if (settled > 0 || rejected.length > 0) options?.onPartialUsage?.(tokenUsage(input, output, cost));
			throw signal.reason;
		}
		const billedCostUsd = results.every(result => result?.billedCostUsd !== undefined)
			? results.reduce((sum, result) => sum + (result?.billedCostUsd ?? 0), 0)
			: undefined;
		const gatewayRequestIds = results.flatMap(result => result.gatewayRequestIds ?? []);
		const gatewayRoute = results.find(result => result?.gatewayRoute !== undefined)?.gatewayRoute;
		return {
			api: this.api,
			provider: this.provider,
			model: results[0]?.model ?? this.model,
			requestedModel: results[0]?.requestedModel ?? this.model,
			confidenceKind: results.some(result => result?.confidenceKind === "native")
				? "native"
				: (results[0]?.confidenceKind ?? "distribution"),
			answers: answers as JudgmentResult<Q>["answers"],
			usage: tokenUsage(input, output, cost),
			...(billedCostUsd === undefined ? {} : { billedCostUsd }),
			...(gatewayRequestIds.length ? { gatewayRequestId: results.at(-1)?.gatewayRequestId, gatewayRequestIds } : {}),
			// Chunks are routed independently and priced at their own routes; any route marks the judgment as routed.
			...(gatewayRoute === undefined ? {} : { gatewayRoute }),
		};
	}

	async #judgeOnce<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: NativeJudgeCallOptions | undefined,
	): Promise<JudgmentResult<Q>> {
		const encoded = this.#wire.encode(request, this.model, options?.imageAssets);
		const body =
			encoded instanceof FormData
				? encoded
				: JSON.stringify(this.#extraBody ? { ...(encoded as object), ...this.#extraBody } : encoded);
		const hasImages = (request.images?.length ?? 0) > 0 || Object.keys(options?.imageAssets ?? {}).length > 0;
		const { payload, gatewayRequestId, gatewayRequestIds, gatewayHeaders } = await this.#request(
			key => {
				const endpoint = this.#endpoint(key);
				return this.#wire.target(`${endpoint.baseUrl}${this.#basePath}`, this.model, endpoint.key);
			},
			"POST",
			body,
			options?.signal,
			{ ...(hasImages ? this.#wire.imageHeaders : undefined), ...options?.headers },
			options,
		);
		const decoded = this.#wire.decode(payload, request);
		if (!decoded) {
			throw new AIError.ProviderResponseError(`${this.label} returned a malformed judgment response`, {
				provider: this.provider,
				kind: "envelope",
			});
		}
		// Wires whose responses never name a model answer as the requested one. Copilot's decision models
		// name their backend (`microsoft-decision-1-1` answers as `microsoft-decision-1.1`); like Copilot's own
		// `decisions.ask`, the Copilot model id is the producer and the backend name is informational.
		const responseModel =
			this.provider === "github-copilot"
				? this.model
				: (decoded.model ?? (this.#wire.omitsResponseModel ? this.model : undefined));
		const gatewayRoute = gatewayHeaders && bifrostGatewayRoute(gatewayHeaders, this.model);
		const usage = decoded.usage;
		// A rejected response was still billed: report its usage before throwing.
		const reportRejectedUsage = () => {
			if (usage.totalTokens === 0 && usage.cost.total === 0) return;
			if (decoded.billedCostUsd === undefined) options?.priceUsage?.(usage, gatewayRoute);
			options?.onPartialUsage?.(usage);
		};
		const reject = (message: string, kind: "content-blocked" | "envelope") => {
			reportRejectedUsage();
			return new AIError.ProviderResponseError(message, { provider: this.provider, kind });
		};
		if (
			(this.#requireResponseModel || this.api === "typesafe" || this.api === "openrouter-decisions") &&
			!judgmentModelMatches(this.expectedModel, { model: responseModel, gatewayRoute })
		) {
			reportRejectedUsage();
			throw new NativeJudgeResponseError("model-mismatch", this.provider);
		}
		const answers: Record<string, Answer> = idMap();
		for (const id in request.questions) {
			const type = request.questions[id].type;
			if (decoded.refused.includes(id)) {
				throw reject(`${this.label} refused to answer question "${id}"`, "content-blocked");
			}
			const answer = decoded.answers[id];
			if (!isAnswerOf(answer, type)) {
				throw reject(
					type === "box"
						? `${this.label} response has a missing or invalid "box" answer for question "${id}"`
						: `${this.label} response is missing a "${type}" answer for question "${id}"`,
					"envelope",
				);
			}
			// Wires forward `noul` verbatim; a value outside [0, 1] (NaN included) must not be cached as an answer.
			if (answer.type === "noul" && !(typeof answer.noul === "number" && answer.noul >= 0 && answer.noul <= 1)) {
				throw reject(
					`${this.label} response has an out-of-range "noul" answer for question "${id}": ${answer.noul}`,
					"envelope",
				);
			}
			answers[id] = answer;
		}
		if (decoded.billedCostUsd === undefined) options?.priceUsage?.(usage, gatewayRoute);
		return {
			api: this.api,
			provider: this.provider,
			model: responseModel ?? this.model,
			requestedModel: this.model,
			confidenceKind: Object.values(request.questions).some(question => question.type === "box")
				? "native"
				: (decoded.confidenceKind ?? "distribution"),
			// Each id was checked against its question's type above.
			answers: answers as JudgmentResult<Q>["answers"],
			usage,
			...(gatewayRequestId === undefined ? {} : { gatewayRequestId, gatewayRequestIds }),
			...(gatewayRoute === undefined ? {} : { gatewayRoute }),
			...(decoded.billedCostUsd === undefined ? {} : { billedCostUsd: decoded.billedCostUsd }),
		};
	}

	/**
	 * Base URL and bearer for one attempt's credential. A GitHub Copilot credential is a JSON
	 * envelope: its GitHub token is the bearer and its plan or enterprise endpoint the host, so a
	 * rotated credential reaches its own account, as on the chat routes.
	 */
	#endpoint(key: string): { baseUrl: string; key: string } {
		if (this.provider !== "github-copilot") return { baseUrl: this.baseUrl, key };
		return {
			baseUrl: resolveGitHubCopilotBaseUrl(this.baseUrl, key) ?? this.baseUrl,
			key: parseGitHubCopilotApiKey(key).accessToken,
		};
	}

	async #request(
		targetForKey: (key: string) => JudgmentTarget,
		method: "GET" | "POST",
		body: string | FormData | undefined,
		callerSignal: AbortSignal | undefined,
		callHeaders?: Record<string, string>,
		context?: NativeJudgeCallOptions,
	): Promise<{ payload: unknown; gatewayRequestId?: string; gatewayRequestIds?: string[]; gatewayHeaders?: Headers }> {
		const timeout = AbortSignal.timeout(this.#timeoutMs);
		const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
		let attempts = 0;
		const gatewayRequestIds: string[] = [];
		const gatewayOptions: GatewayHeaderOptions =
			method === "GET"
				? {
						...this.#gatewayOptions,
						sessionId: undefined,
						inferenceSession: undefined,
						requestPurpose: "discovery",
					}
				: { ...this.#gatewayOptions, ...context };
		return untilAborted(signal, () =>
			withAuth(
				this.#apiKey,
				async key => {
					const target = targetForKey(key);
					const headers = new Headers(this.#headers);
					for (const [name, value] of Object.entries(callHeaders ?? {})) {
						// Per-call feature/routing headers cannot replace the selected credential or wire framing.
						const lower = name.toLowerCase();
						if (
							[
								"authorization",
								"proxy-authorization",
								"x-api-key",
								"api-key",
								"x-goog-api-key",
								"content-type",
							].includes(lower)
						)
							continue;
						headers.set(name, value);
					}
					if (this.provider === "github-copilot") applyCopilotIdentity(headers, callHeaders);
					if (target.token !== NO_AUTH_SENTINEL) {
						const tokenHeader = target.tokenHeader ?? "Authorization";
						if (!headers.has(tokenHeader)) {
							headers.set(tokenHeader, target.tokenHeader ? target.token : `Bearer ${target.token}`);
						}
					}
					if (!headers.has("Accept")) headers.set("Accept", "application/json");
					if (body instanceof FormData) headers.delete("Content-Type");
					else if (body !== undefined) headers.set("Content-Type", "application/json");
					while (true) {
						signal.throwIfAborted();
						attempts++;
						this.#onAttempt?.(attempts);
						let response: Response;
						const inferenceInit = withInferenceUserAgent(target.url, {
							method,
							headers,
							...(body === undefined ? {} : { body }),
							signal,
							redirect: "error",
						});
						const init = withGatewayRequestHeaders(target.url, inferenceInit, gatewayOptions);
						const gatewayRequestId =
							init !== inferenceInit ? (new Headers(init?.headers).get("x-request-id") ?? undefined) : undefined;
						if (gatewayRequestId) {
							gatewayRequestIds.push(gatewayRequestId);
							context?.onGatewayRequestId?.(gatewayRequestId);
						}
						try {
							response = await this.#fetch(target.url, init);
						} catch (error) {
							if (signal.aborted || attempts >= this.#maxAttempts) throw error;
							await sleepLong(backoffMs(attempts - 1, undefined), signal);
							continue;
						}
						if (response.ok) {
							return {
								payload: await this.#readJson(response, signal),
								// Only a request that went to the configured Bifrost gateway reports its routing.
								...(gatewayRequestId === undefined
									? {}
									: { gatewayRequestId, gatewayRequestIds, gatewayHeaders: response.headers }),
							};
						}
						// A gateway 502 can name exhausted upstream credentials, a 401/403 whether the key or the
						// model was refused, and a 400 that the route does not serve the model; other error bodies
						// are not read.
						let code: string | undefined;
						let detail: string | undefined;
						if (
							response.status === 502 ||
							response.status === 401 ||
							response.status === 403 ||
							response.status === 400
						) {
							// A stalled error body must not hold the failure past a short bound.
							const bodySignal = AbortSignal.any([signal, AbortSignal.timeout(ERROR_BODY_TIMEOUT_MS)]);
							const body = await this.#readJson(response, bodySignal).catch(() => undefined);
							const envelope = AIError.OpenAIHttpError.parseEnvelope(body, undefined);
							code = envelope.code ?? (isRecord(body) && typeof body.type === "string" ? body.type : undefined);
							detail = envelope.detail;
						} else {
							await response.body?.cancel().catch(() => {});
						}
						const error = new JudgmentApiError(`${this.label} API error (${response.status})`, response.status, {
							headers: response.headers,
							code,
							detail,
						});
						const terminal =
							[401, 402, 403, 422].includes(response.status) || isGatewayCredentialsExhausted(error);
						if (terminal || !this.#retryableStatuses.has(response.status) || attempts >= this.#maxAttempts) {
							throw error;
						}
						await sleepLong(backoffMs(attempts - 1, response.headers), signal);
					}
				},
				{
					signal,
					isAuthError: error => {
						const status = AIError.status(error);
						return !signal.aborted && attempts < this.#maxAttempts && (status === 401 || status === 403);
					},
				},
			),
		);
	}

	async #readJson(response: Response, signal: AbortSignal): Promise<unknown> {
		const reader = response.body?.getReader();
		if (!reader) throw new NativeJudgeResponseError("invalid-json", this.provider);
		const decoder = new TextDecoder();
		let text = "";
		let bytes = 0;
		try {
			while (true) {
				signal.throwIfAborted();
				const chunk = await untilAborted(signal, () => reader.read());
				if (chunk.done) break;
				bytes += chunk.value.byteLength;
				if (bytes > this.#maxResponseBytes) {
					await reader.cancel().catch(() => {});
					throw new NativeJudgeResponseError("response-too-large", this.provider);
				}
				text += decoder.decode(chunk.value, { stream: true });
			}
			text += decoder.decode();
			return JSON.parse(text);
		} catch (error) {
			if (signal.aborted) throw signal.reason;
			if (error instanceof NativeJudgeResponseError) throw error;
			throw new NativeJudgeResponseError("invalid-json", this.provider);
		} finally {
			if (signal.aborted) await reader.cancel().catch(() => {});
			reader.releaseLock();
		}
	}
}

/**
 * Copilot judge identity: a caller's explicit `Copilot-Integration-Id`, else `COPILOT_INTEGRATION_ID`,
 * replaces the catalog's CLI default (the identity decision routes were verified with), as on the
 * chat routes. Unset keeps the default; judges make no reverse retry on an identity denial.
 */
function applyCopilotIdentity(headers: Headers, requestHeaders: Readonly<Record<string, string>> | undefined): void {
	const identity = resolveCopilotRequestIdentity(requestHeaders);
	if (identity !== undefined) headers.set("Copilot-Integration-Id", identity);
}

/**
 * The {@link NativeJudge} for a catalog judge model: its API's dialect, wire id
 * (`requestModelId ?? id`), base URL, catalog question cap
 * (`judgment-questions-max`), and, for OpenRouter Decisions, the compat
 * `openRouterRouting` (sent as `provider`) and `extraBody` request controls.
 * Shared by the coding agent's judge chain and the auth-gateway System One
 * route so both address a model the same way.
 *
 * @throws ConfigurationError when the model's API is not a judgment API.
 */
export function createNativeJudge(model: Model, connection: NativeJudgeConnection): NativeJudge {
	if (!isJudgmentApi(model.api)) {
		throw new AIError.ConfigurationError(`${model.provider}/${model.id} does not answer native judgments`);
	}
	return new NativeJudge({
		...connection,
		api: model.api,
		provider: model.provider,
		model: model.requestModelId ?? model.id,
		expectedModel: judgmentResponseModelId(model),
		baseUrl: model.baseUrl,
		gateway: model.gateway ?? (model.providerType === "bifrost" ? "bifrost" : undefined),
		basePath: resolveJudgmentBasePath(model),
		maxQuestions: resolveJudgmentQuestionsMax(model),
		supportsImages: nativeJudgmentSupportsImages(model),
		imageInput: resolveJudgmentImageInput(model),
		extraBody: openRouterDecisionsBody(model),
	});
}

/**
 * OpenRouter Decisions request controls from the model's configured compat, in the chat vocabulary:
 * `openRouterRouting` becomes `provider`, then `extraBody` overlays the body as on chat requests.
 * Judgment APIs resolve no compat, so the sparse user `compatConfig` is the source. Applied under any
 * base URL: the Decisions API is OpenRouter's own, and relays forward the body to it.
 */
function openRouterDecisionsBody(model: Model): Record<string, unknown> | undefined {
	const config = model.compatConfig;
	if (model.api !== "openrouter-decisions" || !config) return undefined;
	const routing = "openRouterRouting" in config ? config.openRouterRouting : undefined;
	const extraBody = "extraBody" in config ? config.extraBody : undefined;
	if (!routing && !extraBody) return undefined;
	return { ...(routing && { provider: routing }), ...extraBody };
}
