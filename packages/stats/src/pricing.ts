import { existsSync, readFileSync, statSync } from "node:fs";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { pricingPeerFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { providerEntries, seedModels } from "@oh-my-pi/pi-catalog/compat/providers";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import {
	calculateUncachedInputCost,
	calculateUsageCost,
	type GeneratedProvider,
	getBundledModel,
	getBundledModels,
	getBundledProviders,
	getEffectiveTokenCost,
} from "@oh-my-pi/pi-catalog/models";
import { hasTokenPrice } from "@oh-my-pi/pi-catalog/pricing";
import type { Api, Model, ModelCost, TokenCostLeg } from "@oh-my-pi/pi-catalog/types";
import { getAgentDir, getModelDbPath, VERSION } from "@oh-my-pi/pi-utils";
import type { CostProvenance, StatsSource } from "./shared-types";

export interface RequestIdentityInput {
	provider: string;
	model: string;
	source?: StatsSource;
	route?: string;
	rawProvider?: string;
	rawModel?: string;
}

export interface RequestIdentity {
	provider: string;
	model: string;
	route: string;
	rawProvider: string;
	rawModel: string;
}

export interface RequestPricingInput extends RequestIdentityInput {
	timestamp: number;
	usage: Omit<Usage, "cost"> & { cost?: Partial<Usage["cost"]> };
	tokensKnown?: boolean;
	status?: string | null;
	stopReason?: string | null;
}

export interface ResolvedRequestPricing extends RequestIdentity {
	cost: Usage["cost"];
	unpriced: boolean;
	provenance: CostProvenance;
	reason: string | null;
	noCacheInputCost: number | null;
}

// Historical transport names must remain recognizable after configuration is
// removed. Other aliases come from models.yml's discovery/backend metadata.
// Gateway observations have an implicit outer Bifrost hop; neither transport is
// a serving provider, and repeated hops are intentionally retained as loops.
const HISTORICAL_GATEWAYS: Readonly<Record<string, string>> = {
	bifrost: "bifrost",
	"team-gateway": "team-gateway",
};
const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
	claude: "anthropic",
	gemini: "google",
	grok: "xai",
	codex: "openai-codex",
	// Bifrost's Factory shim serves the Factory provider, not a new vendor.
	factory: "factory-droid",
};
// These are vendor-lineage to public-provider relationships, never model or
// price overrides. Identity classification and all rate cards remain catalog-owned.
const VENDOR_PROVIDERS: Readonly<Record<string, readonly string[]>> = {
	gemini: ["google", "google-vertex"],
	gemma: ["google", "google-vertex"],
	kimi: ["moonshot", "moonshot-cn"],
	glm: ["zai", "zai-coding-plan"],
	mimo: ["xiaomi"],
	qwen: ["alibaba", "alibaba-cn"],
	meta: ["meta"],
	amazon: ["amazon-bedrock"],
};

let providerIds: Map<string, string> | undefined;
let modelIndex: Map<string, Model<Api>[]> | undefined;
const referenceModels = new Map<string, Map<string, Model<Api>>>();
let gatewayModelIndexes = new WeakMap<Model<Api>[], Map<string, Model<Api>[]>>();
let configuration:
	| {
			file: string;
			mtime: number;
			providers: Map<string, string>;
			gateways: Map<string, string>;
			gatewayCaches: Map<string, readonly string[]>;
	  }
	| undefined;

function catalogProviders(): Map<string, string> {
	return (providerIds ??= new Map(getBundledProviders().map(provider => [provider.toLowerCase(), provider])));
}

function exactModels(id: string): readonly Model<Api>[] {
	if (!modelIndex) {
		modelIndex = new Map();
		for (const provider of getBundledProviders()) {
			for (const model of getBundledModels(provider)) {
				const key = model.id.toLowerCase();
				const candidates = modelIndex.get(key);
				if (candidates) candidates.push(model);
				else modelIndex.set(key, [model]);
			}
		}
	}
	return modelIndex.get(id.toLowerCase()) ?? [];
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function gatewayCacheIds(provider: string, discovery: Record<string, unknown> | undefined): readonly string[] {
	if (discovery?.type !== "openai-models-list") return [provider];
	const bare = discovery.injectV1 === false ? "-bare" : "";
	const responses = discovery.openaiResponses === true ? "-responses" : "";
	const bifrost = discovery.bifrost === true ? "-bifrost-pages-v1" : "";
	const reasoning = discovery.advertisedReasoning === false ? "advertised-off-context-v9" : "context-v9";
	// These are ModelRegistry's current discovery namespaces, not retired snapshots.
	const prefix = `${provider}:openai-models-list${bare}${responses}${bifrost}-${reasoning}`;
	return provider === "bifrost" ? [`${prefix}-client-v1`, `${prefix}-gateway-v1`] : [prefix];
}

/** Refresh once per sync, not once per request; never read credentials into rows. */
export function refreshRequestIdentityConfiguration(): void {
	const file = path.join(getAgentDir(), "models.yml");
	let mtime = 0;
	try {
		mtime = statSync(file).mtimeMs;
	} catch {
		// A missing model configuration is normal for the standalone dashboard.
	}
	if (configuration?.file === file && configuration.mtime === mtime) return;
	gatewayModelIndexes = new WeakMap();
	configuration = {
		file,
		mtime,
		providers: new Map(),
		gateways: new Map(Object.entries(HISTORICAL_GATEWAYS)),
		gatewayCaches: new Map(Object.keys(HISTORICAL_GATEWAYS).map(provider => [provider, [provider]])),
	};
	if (!mtime) return;
	try {
		const providers = record(record(Bun.YAML.parse(readFileSync(file, "utf8")))?.providers);
		for (const [name, value] of Object.entries(providers ?? {})) {
			configuration.providers.set(name.toLowerCase(), name);
			const config = record(value);
			const discovery = record(config?.discovery);
			const gateway = discovery?.bifrost === true || config?.providerType === "bifrost";
			if (gateway) {
				configuration.gateways.set(name.toLowerCase(), HISTORICAL_GATEWAYS[name.toLowerCase()] ?? "bifrost");
			}
			if (configuration.gateways.has(name.toLowerCase())) {
				configuration.gatewayCaches.set(name.toLowerCase(), gatewayCacheIds(name, discovery));
			}
		}
	} catch {
		// A broken optional configuration cannot prevent historical stats loading.
	}
}

function identityConfiguration() {
	if (!configuration || configuration.file !== path.join(getAgentDir(), "models.yml")) {
		refreshRequestIdentityConfiguration();
	}
	return configuration!;
}

/**
 * Bump whenever this module's identity or pricing rules change what
 * repricing stores, so the next sync reprices every stored request.
 */
const REQUEST_PRICING_VERSION = 1;
let bundledPricingHash: string | undefined;
const gatewayCatalogHashes = new WeakMap<readonly Model<Api>[], string>();

function fingerprint(value: unknown): string {
	return Bun.hash(JSON.stringify(value)).toString(36);
}

/**
 * Stable hash of every input {@link resolveRequestPricing} reads besides the
 * request itself: this module's pricing version, the app version with its
 * bundled rate cards and seed rows, the models.yml identity configuration,
 * and the gateway catalogs cached in the model database. Pricing reads no
 * clock, so under an unchanged fingerprint an unchanged stored row reprices
 * to the values it already holds.
 */
export function requestPricingFingerprint(): string {
	refreshRequestIdentityConfiguration();
	const config = configuration!;
	// The bundled catalog cannot change within a process.
	bundledPricingHash ??= fingerprint([
		VERSION,
		getBundledProviders().map(provider => [
			provider,
			getBundledModels(provider).map(model => [model.id, model.cost, model.identity]),
		]),
		providerEntries(),
	]);
	const dbPath = getModelDbPath();
	const gatewayCatalogs = existsSync(dbPath)
		? [...new Set([...config.gatewayCaches.values()].flat())].map(cacheId => {
				const cache = readModelCache<Api>(cacheId, Infinity, Date.now, dbPath);
				if (!cache?.payloadAuthoritative) return [cacheId, null];
				let cards = gatewayCatalogHashes.get(cache.models);
				if (cards === undefined) {
					cards = fingerprint(
						cache.models.map(model => [model.provider, model.id, model.requestModelId ?? null, model.cost]),
					);
					gatewayCatalogHashes.set(cache.models, cards);
				}
				return [cacheId, cards];
			})
		: [];
	return fingerprint([
		REQUEST_PRICING_VERSION,
		bundledPricingHash,
		[...config.providers],
		[...config.gateways],
		[...config.gatewayCaches],
		gatewayCatalogs,
	]);
}

function canonicalProvider(provider: string): string {
	const trimmed = provider.trim();
	const lower = trimmed.toLowerCase();
	return (
		PROVIDER_ALIASES[lower] ??
		catalogProviders().get(lower) ??
		identityConfiguration().providers.get(lower) ??
		trimmed
	);
}

/** Separate transport envelopes from the serving provider without guessing models. */
export function normalizeRequestIdentity(input: RequestIdentityInput): RequestIdentity {
	const rawProvider = input.rawProvider ?? input.provider;
	const rawModel = input.rawModel ?? input.model;
	const config = identityConfiguration();
	let provider = rawProvider.trim();
	let model = rawModel.trim();
	const hops: string[] = [];
	const hasRawGateway =
		config.gateways.has(provider.toLowerCase()) || config.gateways.has(model.split("/", 1)[0].toLowerCase());
	const retainedRoute = hasRawGateway ? undefined : input.route;
	if (retainedRoute && retainedRoute !== "direct") hops.push(...retainedRoute.split(/→|->/).map(hop => hop.trim()));
	else if (input.source === "gateway") hops.push("bifrost");
	const gateway = config.gateways.get(provider.toLowerCase());
	if (gateway) {
		if (!retainedRoute) hops.push(gateway);
		provider = "unknown";
	}
	// A gateway-qualified selector explicitly names the next hop or upstream,
	// including custom Bifrost providers that are not bundled in the catalog.
	let awaitingProvider = gateway !== undefined;
	while (model.includes("/")) {
		const slash = model.indexOf("/");
		const prefix = model.slice(0, slash);
		const lower = prefix.toLowerCase();
		const hop = config.gateways.get(lower);
		if (hop) {
			hops.push(hop);
			model = model.slice(slash + 1);
			awaitingProvider = true;
			provider = "unknown";
			continue;
		}
		if (awaitingProvider) {
			provider = canonicalProvider(prefix);
			model = model.slice(slash + 1);
			awaitingProvider = false;
			continue;
		}
		// Public vendor namespaces on reseller model IDs are not serving providers.
		// Strip only a known namespace or an exact catalog match for the remainder.
		const remainder = model.slice(slash + 1);
		if (catalogProviders().has(lower) || config.providers.has(lower) || exactModels(remainder).length > 0) {
			model = remainder;
			continue;
		}
		break;
	}
	// A paired gateway observation may recover the serving provider for a
	// native journal that recorded only the answered model, not its selector.
	// Keep that evidence without rewriting the original recorded identity.
	if (
		awaitingProvider &&
		input.provider !== rawProvider &&
		input.provider !== "unknown" &&
		!config.gateways.has(input.provider.toLowerCase())
	) {
		provider = canonicalProvider(input.provider);
		if (input.route && input.route !== "direct") {
			const recoveredHops = input.route.split(/→|->/).map(hop => hop.trim());
			if (hops.every((hop, index) => recoveredHops[index] === hop)) {
				hops.splice(0, hops.length, ...recoveredHops);
			}
		}
	}
	provider = canonicalProvider(provider) || "unknown";
	if (provider === "cursor" && !getBundledModel("cursor", model)) model = cursorLaneId(model) ?? model;
	const own = getBundledModel(provider as GeneratedProvider, model);
	const exact = own?.id.toLowerCase() === model.toLowerCase() ? own : exactModels(model)[0];
	return {
		provider,
		model: exact?.id ?? model,
		route: hops.length ? hops.join("→") : "direct",
		rawProvider,
		rawModel,
	};
}

const CURSOR_EFFORT_SUFFIX = /-(?:none|minimal|low|medium|high|xhigh)$/i;

/**
 * Cursor encodes request options in its selectors: effort suffixes
 * (`grok-4.7-xhigh`, `cursor-grok-4.6-high`) and parameter tuples
 * (`grok-4.7[context=500k,reasoning_effort=high,fast=false]`). Cursor prices
 * the lane (model, context, fast), not the effort, so return the exact Cursor
 * catalog id for that lane, or nothing when no such id exists.
 */
function cursorLaneId(selector: string): string | undefined {
	const tuple = /^([^[\]]+)\[([^\]]*)\]$/.exec(selector);
	if (tuple) {
		const params = new Map(
			tuple[2].split(",").map(pair => {
				const [key, value = ""] = pair.split("=");
				return [key.trim().toLowerCase(), value.trim().toLowerCase()] as const;
			}),
		);
		let lane = tuple[1].trim();
		const context = params.get("context");
		if (context && getBundledModel("cursor", `${lane}-${context}`)) lane = `${lane}-${context}`;
		if (params.get("fast") === "true") lane = `${lane}-fast`;
		return getBundledModel("cursor", lane)?.id;
	}
	const lane = selector.replace(CURSOR_EFFORT_SUFFIX, "");
	return lane !== selector ? getBundledModel("cursor", lane)?.id : undefined;
}

// https://x.ai/news/grok-build-0-1: `grok-build-0.1` "is the same model that
// powers Grok Build". Apply that only up to Grok 4.5's arrival on the Grok
// Build route (first served 2026-07-10); later `grok-build` requests stay
// unpriced until their served model is known.
const GROK_BUILD_ALIAS_UNTIL = Date.parse("2026-07-10T00:00:00Z");

// Subscription selectors encode model identity, never a tariff. Each target must
// still have an exact, priced bundled row; neither effort nor vendor suffixes
// are stripped from arbitrary selectors.
const SUBSCRIPTION_MODEL_ALIASES: Readonly<Record<string, Readonly<Record<string, readonly [string, string]>>>> = {
	perplexity: {
		gpt52: ["openai", "gpt-5.2"],
		gpt5: ["openai", "gpt-5"],
		gpt54: ["openai", "gpt-5.4"],
		gpt51: ["openai", "gpt-5.1"],
		gpt41: ["openai", "gpt-4.1"],
		o4mini: ["openai", "o4-mini"],
		gemini31pro_high: ["google", "gemini-3.1-pro-preview"],
		gemini30pro: ["google", "gemini-3-pro-preview"],
		gemini25pro: ["google", "gemini-2.5-pro"],
		grok4: ["xai", "grok-4"],
		kimik26thinking: ["nanogpt", "moonshotai/kimi-k2.6:thinking"],
		r1: ["nanogpt", "deepseek-r1"],
	},
	warp: {
		"glm-5.2-fireworks": ["zai", "glm-5.2"],
		"claude-5-sonnet-high": ["anthropic", "claude-sonnet-5"],
	},
};

function unresolvedModelReason(identity: RequestIdentity): string {
	return SUBSCRIPTION_MODEL_ALIASES[identity.provider] ||
		["cursor", "lmarena", "factory-droid", "devin", "xai-oauth"].includes(identity.provider) ||
		identity.model === "grok-composer-2.5-fast"
		? "Unresolved subscription model alias"
		: "No exact priced catalog model";
}

/** Exact model-identity aliases established by the model maker, never by price similarity. */
function aliasedCatalogModel(identity: RequestIdentity, timestamp: number): Model<Api> | undefined {
	const model = identity.model.toLowerCase();
	// Clef and Clef Flash are Cloudflare's decision models; Experiential Labs
	// and Bifrost-labeled routes serve the same bare ids
	// (https://api.experientiallabs.ai/api/models/clef, retrieved 2026-10-28).
	// This is the maker's public card, not an Experiential account charge.
	if (model === "clef" || model === "clef-flash") return bundled("cloudflare-workers-ai", `@cf/cloudflare/${model}`);
	if (
		model === "grok-build" &&
		["xai", "xai-oauth"].includes(identity.provider) &&
		Number.isFinite(timestamp) &&
		timestamp > 0 &&
		timestamp < GROK_BUILD_ALIAS_UNTIL
	) {
		return bundled("xai", "grok-build-0.1");
	}
	return undefined;
}

function bundled(provider: string, id: string): Model<Api> | undefined {
	const exact =
		getBundledModel(provider as GeneratedProvider, id) ??
		exactModels(id).find(model => model.provider.toLowerCase() === provider.toLowerCase());
	if (exact) return exact;
	// Retired inference ids may retain an exact public price seed without
	// being selectable in the callable bundle. Materialize each reference once.
	let references = referenceModels.get(provider);
	const cached = references?.get(id);
	if (cached) return cached;
	const seed = seedModels(provider).find(model => model.id === id);
	if (!seed) return undefined;
	const model = buildModel(seed);
	if (!references) {
		references = new Map();
		referenceModels.set(provider, references);
	}
	references.set(id, model);
	return model;
}

function recordedCatalogModel(identity: RequestIdentity): Model<Api> | undefined {
	// Some providers publish a namespaced wire ID even when its canonical
	// display ID is bare. Try only exact suffixes under this serving provider.
	let selector = identity.rawModel.trim();
	while (selector) {
		const model = bundled(identity.provider, selector);
		if (model) return model;
		const slash = selector.indexOf("/");
		if (slash === -1) break;
		selector = selector.slice(slash + 1);
	}
	return undefined;
}

function hasRate(cost: ModelCost): boolean {
	return (
		!cost.unknown &&
		(hasTokenPrice(cost) ||
			cost.longContext?.some(hasTokenPrice) === true ||
			cost.timeBased?.effectiveRates?.some(card => hasTokenPrice(card) || card.longContext?.some(hasTokenPrice)) ===
				true)
	);
}

function explicitlyFree(model: Model<Api>, identity: RequestIdentity): boolean {
	return (
		!model.cost.unknown &&
		!model.cost.unknownLegs?.length &&
		!hasRate(model.cost) &&
		!model.cost.longContext?.some(card => card.unknownLegs?.length) &&
		!model.cost.timeBased?.effectiveRates?.some(
			card => card.unknownLegs?.length || card.longContext?.some(tier => tier.unknownLegs?.length),
		) &&
		[
			model.cost.input,
			model.cost.output,
			model.cost.cacheRead,
			model.cost.cacheWrite,
			model.cost.perRequest ?? 0,
			model.cost.perImage ?? 0,
			model.cost.perWebSearch ?? 0,
		].every(rate => rate === 0) &&
		/(?:^|[-/:])free(?:$|[-/:])/i.test(`${identity.model}/${identity.rawModel}/${identity.route}`)
	);
}

type CatalogPricingSelection =
	| { model: Model<Api>; provenance: "catalog-public" | "catalog-gateway" | "catalog-free"; reason?: never }
	| { model?: undefined; provenance?: undefined; reason?: string };

function gatewayIdentityKey(identity: RequestIdentity): string {
	// The OMP hop is transparent within the same Bifrost-published catalog.
	// Other paths, including repeated Bifrost hops, retain their own identity.
	const route = identity.route === "bifrost→team-gateway" ? "bifrost" : identity.route;
	return `${route}\0${identity.provider.toLowerCase()}\0${identity.model.toLowerCase()}`;
}

function gatewayModelIndex(models: Model<Api>[]): Map<string, Model<Api>[]> {
	const cached = gatewayModelIndexes.get(models);
	if (cached) return cached;
	const index = new Map<string, Model<Api>[]>();
	const config = identityConfiguration();
	for (const model of models) {
		if (!config.gateways.has(model.provider.toLowerCase())) continue;
		const identity = normalizeRequestIdentity({ provider: model.provider, model: model.id });
		if (identity.provider === "unknown") continue;
		const key = gatewayIdentityKey(identity);
		if (
			model.requestModelId &&
			gatewayIdentityKey(normalizeRequestIdentity({ provider: model.provider, model: model.requestModelId })) !== key
		)
			continue;
		const providerKey = `${model.provider.toLowerCase()}\0${key}`;
		const matches = index.get(providerKey);
		if (matches) matches.push(model);
		else index.set(providerKey, [model]);
	}
	gatewayModelIndexes.set(models, index);
	return index;
}

function gatewayCatalogModel(identity: RequestIdentity): CatalogPricingSelection {
	if (identity.route === "direct" || identity.provider === "unknown") return {};
	const config = identityConfiguration();
	const provider = [
		identity.rawProvider.trim(),
		identity.rawModel.trim().split("/", 1)[0],
		identity.route.split("→", 1)[0],
	].find(
		provider =>
			config.gateways.has(provider.toLowerCase()) &&
			!(provider.toLowerCase() === "team-gateway" && identity.route.startsWith("bifrost→")),
	);
	if (!provider) return {};
	const cacheIds = config.gatewayCaches.get(provider.toLowerCase());
	const dbPath = getModelDbPath();
	// A standalone dashboard must not create a discovery database.
	if (!cacheIds || !existsSync(dbPath)) return {};
	const candidates: Model<Api>[] = [];
	for (const cacheId of cacheIds) {
		// Historical stats use the last published card, not a live discovery
		// refresh. Compatibility and payload authority still come from the reader.
		const cache = readModelCache<Api>(cacheId, Infinity, Date.now, dbPath);
		if (!cache?.payloadAuthoritative) continue;
		const key = `${provider.toLowerCase()}\0${gatewayIdentityKey(identity)}`;
		for (const model of gatewayModelIndex(cache.models).get(key) ?? []) {
			if (hasRate(model.cost)) candidates.push(model);
		}
	}
	if (!candidates.length) return {};
	const model = candidates[0];
	const card = JSON.stringify(model.cost);
	if (!candidates.every(candidate => JSON.stringify(candidate.cost) === card)) {
		return { reason: "Conflicting exact gateway catalog prices" };
	}
	return { model, provenance: "catalog-gateway" };
}

/** Public vendor rows win over seat/reseller cards, always using an exact ID. */
function catalogModel(identity: RequestIdentity, timestamp: number): CatalogPricingSelection {
	const selector = identity.model.toLowerCase();
	const aliasId =
		identity.provider === "perplexity" ? selector.replace(/^(gpt5(?:[124])?)_thinking$/, "$1") : selector;
	const alias = SUBSCRIPTION_MODEL_ALIASES[identity.provider]?.[aliasId];
	if (alias) {
		const model = getBundledModel(alias[0], alias[1]);
		return model?.id === alias[1] && model.provider === alias[0] && hasRate(model.cost)
			? { model, provenance: "catalog-public" }
			: { reason: "Unresolved subscription model alias" };
	}
	const aliased = aliasedCatalogModel(identity, timestamp);
	if (aliased && hasRate(aliased.cost)) return { model: aliased, provenance: "catalog-public" };
	const direct = bundled(identity.provider, identity.model) ?? recordedCatalogModel(identity);
	if (direct && explicitlyFree(direct, identity)) return { model: direct, provenance: "catalog-free" };
	const requested = direct?.identity ?? classifyModel(identity.provider, identity.model, { lenient: true });
	const peer = pricingPeerFor(identity.provider, identity.model);
	for (const provider of peer?.peers ?? []) {
		const model = bundled(provider, identity.model);
		if (model && hasRate(model.cost)) return { model, provenance: "catalog-public" };
	}
	const modelClass = requested.class;
	const vendors = VENDOR_PROVIDERS[modelClass] ?? [modelClass];
	for (const vendor of vendors) {
		const model = bundled(vendor, identity.model);
		if (model && hasRate(model.cost)) return { model, provenance: "catalog-public" };
	}
	// A seat row may already contain its peer's different-model price. Only
	// exact public rows above are safe before the peer identity check below.
	const needsPeerAlias = peer !== undefined && peer.peerId !== identity.model;
	if (!needsPeerAlias && direct && hasRate(direct.cost)) return { model: direct, provenance: "catalog-public" };
	const exact = exactModels(identity.model);
	const priced = needsPeerAlias ? [] : exact.filter(model => hasRate(model.cost));
	if (priced.length > 0) {
		const card = JSON.stringify(priced[0].cost);
		if (priced.every(model => JSON.stringify(model.cost) === card)) {
			return { model: priced[0], provenance: "catalog-public" };
		}
	}
	const free = exact.find(model => explicitlyFree(model, identity));
	if (free) return { model: free, provenance: "catalog-free" };
	const gateway = gatewayCatalogModel(identity);
	if (gateway.model || gateway.reason) return gateway;
	if (peer && needsPeerAlias) {
		// A declared alias must establish the same revision, not a family rate.
		for (const provider of peer.peers) {
			const model = bundled(provider, peer.peerId);
			if (
				model &&
				hasRate(model.cost) &&
				requested.class !== "unknown" &&
				requested.class === model.identity.class &&
				requested.family === model.identity.family &&
				requested.revision !== undefined &&
				requested.revision === model.identity.revision
			)
				return { model, provenance: "catalog-public" };
		}
		return { reason: "Catalog pricing alias does not establish the same model revision" };
	}
	return {
		reason:
			priced.length > 0
				? "Conflicting exact catalog prices without a public vendor card"
				: unresolvedModelReason(identity),
	};
}

function zeroCost(): Usage["cost"] {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
}

function normalizedSourceCost(raw: Partial<Usage["cost"]> | undefined): Usage["cost"] | undefined {
	if (!raw) return undefined;
	const input = raw.input ?? 0;
	const output = raw.output ?? 0;
	const cacheRead = raw.cacheRead ?? 0;
	const cacheWrite = raw.cacheWrite ?? 0;
	const total = raw.total ?? input + output + cacheRead + cacheWrite;
	return { input, output, cacheRead, cacheWrite, total };
}

function catalogRateAvailability(
	cost: ModelCost,
	input: RequestPricingInput,
): { unknownUsedLeg: boolean; unknownInput: boolean } {
	const effective = getEffectiveTokenCost(cost, input.timestamp);
	const prompt =
		input.usage.input +
		input.usage.cacheRead +
		input.usage.cacheWrite +
		(input.usage.orchestration?.input ?? 0) +
		(input.usage.orchestration?.cacheRead ?? 0);
	let selected = effective;
	let start = -Infinity;
	for (const tier of effective.longContext ?? []) {
		const threshold = tier.inputThresholdInclusive
			? Math.ceil(tier.inputThreshold)
			: Math.floor(tier.inputThreshold) + 1;
		if (prompt >= threshold && threshold > start) {
			selected = tier;
			start = threshold;
		}
	}
	const counts: Record<TokenCostLeg, number> = {
		input: input.usage.input + (input.usage.orchestration?.input ?? 0),
		output: input.usage.output + (input.usage.orchestration?.output ?? 0),
		cacheRead: input.usage.cacheRead + (input.usage.orchestration?.cacheRead ?? 0),
		cacheWrite: input.usage.cacheWrite,
	};
	return {
		unknownUsedLeg: selected.unknown === true || (selected.unknownLegs?.some(leg => counts[leg] > 0) ?? false),
		unknownInput: selected.unknown === true || (selected.unknownLegs?.includes("input") ?? false),
	};
}

function hasNonzeroUsage(value: unknown): boolean {
	if (typeof value === "number") return value !== 0;
	if (value && typeof value === "object") {
		for (const key in value) {
			if (hasNonzeroUsage((value as Record<string, unknown>)[key])) return true;
		}
	}
	return false;
}

const FAILED_REQUEST_STATES: Readonly<Record<string, true>> = {
	error: true,
	failed: true,
	aborted: true,
	abort: true,
	cancelled: true,
	canceled: true,
	timeout: true,
	timed_out: true,
	rejected: true,
	blocked: true,
};

function explicitlyFailed(input: RequestPricingInput): boolean {
	return [input.status, input.stopReason].some(
		state => typeof state === "string" && FAILED_REQUEST_STATES[state.trim().toLowerCase()] === true,
	);
}

/** The only cost-resolution path for transcripts and external observations. */
export function resolveRequestPricing(input: RequestPricingInput): ResolvedRequestPricing {
	const identity = normalizeRequestIdentity(input);
	const selected = catalogModel(identity, input.timestamp);
	const card = selected.model?.cost;
	const timestampKnown = Number.isFinite(input.timestamp) && input.timestamp > 0;
	const sourceCost = normalizedSourceCost(input.usage.cost);
	const prompt =
		input.usage.input +
		input.usage.cacheRead +
		input.usage.cacheWrite +
		(input.usage.orchestration?.input ?? 0) +
		(input.usage.orchestration?.cacheRead ?? 0);
	const availability = card ? catalogRateAvailability(card, input) : undefined;
	const noCacheInputCost =
		card && (!card.timeBased || timestampKnown) && input.tokensKnown !== false && !availability?.unknownInput
			? calculateUncachedInputCost(card, prompt, input.timestamp)
			: null;
	const result = (
		cost: Usage["cost"],
		provenance: CostProvenance,
		reason: string | null = null,
	): ResolvedRequestPricing => ({
		...identity,
		cost,
		unpriced: provenance === "unpriced",
		provenance,
		reason,
		noCacheInputCost:
			provenance === "unpriced" ||
			provenance === "non-billable" ||
			(provenance === "source" &&
				!["input", "output", "cacheRead", "cacheWrite"].every(leg =>
					Number.isFinite(input.usage.cost?.[leg as TokenCostLeg]),
				))
				? null
				: noCacheInputCost,
	});
	// Paid routes often report subscription-covered usage as zero. Only a
	// positive recorded charge overrides the public API-equivalent estimate.
	if (sourceCost && Number.isFinite(sourceCost.total) && sourceCost.total > 0) {
		return result(sourceCost, "source");
	}
	if (identity.model === "<synthetic>") {
		return result(zeroCost(), "non-billable", "Non-billable synthetic message");
	}
	// Missing measurements are not proof of zero usage. Only a known empty
	// report or an explicit terminal failure establishes an empty attempt.
	const confirmedEmpty =
		input.tokensKnown !== false &&
		input.usage.input === 0 &&
		input.usage.output === 0 &&
		input.usage.cacheRead === 0 &&
		input.usage.cacheWrite === 0 &&
		input.usage.totalTokens === 0;
	if (!hasNonzeroUsage(input.usage) && (confirmedEmpty || explicitlyFailed(input))) {
		return result(zeroCost(), "no-usage");
	}
	if (!selected.model || !card) {
		return result(zeroCost(), "unpriced", selected.reason ?? unresolvedModelReason(identity));
	}
	if (selected.provenance === "catalog-free") return result(zeroCost(), "catalog-free");
	if (input.tokensKnown === false) return result(zeroCost(), "unpriced", "Incomplete token counters");
	if (card.timeBased && !timestampKnown)
		return result(zeroCost(), "unpriced", "Missing request timestamp for scheduled pricing");
	if (availability?.unknownUsedLeg) return result(zeroCost(), "unpriced", "Catalog rate missing for a used token leg");
	const usage: Usage = { ...input.usage, cost: zeroCost() };
	return result(calculateUsageCost(card, usage, input.timestamp), selected.provenance);
}
