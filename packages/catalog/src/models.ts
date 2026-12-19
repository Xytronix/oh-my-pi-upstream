import { classifyModel } from "./compat/taxonomy";
import { modelMatchesHost } from "./hosts";
import { dueDatedCard, dueEffectiveRate, normalizeUnpricedCost } from "./pricing";
import { getCatalogProvider, getCatalogProviders, openModelCatalog } from "./model-catalog-format";
import modelsData from "./models.json" with { type: "json" };
import type {
	Api,
	EffectiveTokenCost,
	LongContextTokenCost,
	Model,
	ModelCost,
	ModelPlanRate,
	ModelPricingStatus,
	PeakPricingWindow,
	TimeBasedCost,
	TokenCost,
	TokenCostLeg,
	Usage,
} from "./types";

/**
 * Static bundled model registry loaded from `models.json`.
 *
 * This module intentionally exposes compile-time defaults only.
 * It does not include runtime discovery, models.dev overlays, or on-disk cache state.
 *
 * For runtime-aware resolution, use `createModelManager()` / `resolveProviderModels()`.
 */
const catalog = openModelCatalog(modelsData);
let bundledCatalogHash: string | undefined;

/** Content identity of the generated catalog, independent of which providers have been decoded. */
export function getBundledCatalogHash(): string {
	return (bundledCatalogHash ??= Bun.hash(JSON.stringify(modelsData)).toString(36));
}
const bundledProviders: readonly GeneratedProvider[] = Object.freeze(getCatalogProviders(catalog));
const bundledProviderSet = new Set<string>(bundledProviders);
const modelRegistry = new Map<string, Map<string, Model<Api>>>();

/** Trailing release stamp on a pinned snapshot id: `claude-opus-4-20250514`, `gpt-4-0613`. */
const DATED_SNAPSHOT_PATTERN = /-\d{4,8}$/;

/**
 * A pinned snapshot is the same model as its rolling alias, so a snapshot row
 * reporting no thinking while an identically-classified sibling thinks is
 * stale upstream metadata, not a capability difference
 * (`claude-opus-4-20250514` reads non-reasoning beside `claude-opus-4-0`).
 *
 * The snapshot adopts that sibling's thinking policy only when a classified
 * family and revision, thinking variant, context window and input price all
 * match. A class-only identity cannot establish that two rows are the same
 * model; an instruct SKU must not borrow a thinking SKU's policy.
 */
export function inheritSnapshotThinking(models: Map<string, Model<Api>>): void {
	const thinkingSiblings: Model<Api>[] = [];
	const snapshots: Model<Api>[] = [];
	for (const [id, model] of models) {
		if (model.thinking) thinkingSiblings.push(model);
		else if (!model.reasoning && DATED_SNAPSHOT_PATTERN.test(id)) snapshots.push(model);
	}
	if (snapshots.length === 0 || thinkingSiblings.length === 0) return;
	for (const snapshot of snapshots) {
		if (snapshot.identity.family === undefined || snapshot.identity.revision === undefined) continue;
		const sibling = thinkingSiblings.find(
			candidate =>
				candidate.identity.class === snapshot.identity.class &&
				candidate.identity.family === snapshot.identity.family &&
				candidate.identity.revision === snapshot.identity.revision &&
				candidate.identity.thinkingVariant === snapshot.identity.thinkingVariant &&
				candidate.contextWindow === snapshot.contextWindow &&
				candidate.cost.input === snapshot.cost.input,
		);
		if (!sibling) continue;
		snapshot.reasoning = true;
		snapshot.thinking = sibling.thinking;
	}
}

/** Return one provider's bundled models, materialized by the generator. */
function getProviderModels(provider: string): Map<string, Model<Api>> | undefined {
	const cachedModels = modelRegistry.get(provider);
	if (cachedModels !== undefined) return cachedModels;
	const rawModels = getCatalogProvider(catalog, provider);
	if (!rawModels) return undefined;

	const providerModels = new Map<string, Model<Api>>();
	for (const id in rawModels) {
		const row = rawModels[id];
		// Legacy single-tier cards become the canonical tier list. Decoded nested
		// values are shared, so replace the card rather than mutating it.
		const longContext = row.cost.longContext as unknown;
		if (longContext !== null && typeof longContext === "object" && !Array.isArray(longContext)) {
			row.cost = { ...row.cost, longContext: [longContext as LongContextTokenCost] };
		}
		// Rows baked before the compat engine (and stale cache snapshots) lack
		// `identity`; classify lazily so consumers can rely on the field.
		row.identity ??= classifyModel(provider, id, { lenient: true });
		// Snapshot rows can carry an upstream "no price" sentinel (OpenRouter's
		// `-1` for dynamic routers); it is an unknown rate, never a free one.
		row.cost = normalizeUnpricedCost(row.cost);
		providerModels.set(id, row);
	}
	inheritSnapshotThinking(providerModels);
	modelRegistry.set(provider, providerModels);
	return providerModels;
}

/** Provider identifier accepted by the bundled model registry. */
export type GeneratedProvider = string;

/** Whether `provider` has bundled rows in models.json (e.g. a provider id authored in KDL). */
export function isGeneratedProvider(provider: string): provider is GeneratedProvider {
	return bundledProviderSet.has(provider);
}

/** Look up a bundled model; nested catalog values are shared and must not be mutated. */
export function getBundledModel<TApi extends Api = Api>(provider: GeneratedProvider, modelId: string): Model<TApi> {
	const providerModels = getProviderModels(provider);
	return providerModels?.get(modelId) as Model<TApi>;
}

/** Resolve a `<provider>/<model-id>` spec (e.g. a CLI `--model` value) to a bundled model; throws when malformed or unknown. */
export function resolveBundledModelSpec(
	spec: string,
	label = "model",
): { provider: GeneratedProvider; model: Model<Api> } {
	const slash = spec.indexOf("/");
	if (slash <= 0) throw new Error(`${label} must be <provider>/<model-id>, got "${spec}"`);
	const provider = spec.slice(0, slash);
	const model = getBundledModel(provider, spec.slice(slash + 1));
	if (!model) throw new Error(`unknown model "${spec}" (not in bundled catalog)`);
	return { provider, model };
}

/** List providers with bundled rows; the array is shared and frozen. */
export function getBundledProviders(): readonly GeneratedProvider[] {
	return bundledProviders;
}

/** List a provider's bundled models; nested catalog values are shared and must not be mutated. */
export function getBundledModels(provider: GeneratedProvider): Model<Api>[] {
	const models = getProviderModels(provider);
	return models ? (Array.from(models.values()) as Model<Api>[]) : [];
}
/**
 * First prompt size a long-context tier prices: its threshold when inclusive,
 * otherwise the next whole token. Tiers are ordered by this, so an inclusive and
 * an exclusive tier on the same raw threshold have distinct, ordered starts.
 */
function longContextTierStart(tier: LongContextTokenCost): number {
	return tier.inputThresholdInclusive === true ? Math.ceil(tier.inputThreshold) : Math.floor(tier.inputThreshold) + 1;
}

const bundledSlices = new Map<string, readonly Model<Api>[]>();
const kSliceProvider = Symbol("bundledSlice.provider");
const emptySlice: readonly Model<Api>[] = Object.freeze([]);

/** Stable read-only view for consumers that reuse a bundled provider's content identity. */
export function getBundledModelSlice(provider: GeneratedProvider): readonly Model<Api>[] {
	const cached = bundledSlices.get(provider);
	if (cached) return cached;
	const models = getProviderModels(provider);
	if (!models) return emptySlice;
	const slice = Array.from(models.values());
	Object.defineProperty(slice, kSliceProvider, { value: provider });
	Object.freeze(slice);
	bundledSlices.set(provider, slice);
	return slice;
}

function bundledSliceProvider(models: readonly unknown[]): string | undefined {
	const provider = kSliceProvider in models ? models[kSliceProvider] : undefined;
	return typeof provider === "string" && bundledSlices.get(provider) === models ? provider : undefined;
}

/** Only catalog-owned slices have immutable membership and shared read-only rows. */
export function isBundledModelSlice(models: readonly unknown[]): boolean {
	return bundledSliceProvider(models) !== undefined;
}

/** Digest of a nonempty bundled slice, without decoding its rows. Empty and legacy slices use the normal resolver. */
export function getBundledProviderModelHash(provider: string): string | undefined {
	const hash = catalog.data.providerHashes?.[provider];
	return typeof hash === "string" && catalog.data.providers.find(row => row[0] === provider)?.[2].length
		? hash
		: undefined;
}

/** Only unmodified generator-materialized slices have a precomputed content digest. */
export function getBundledModelSliceHash(models: readonly unknown[]): string | undefined {
	const provider = bundledSliceProvider(models);
	return provider === undefined ? undefined : catalog.data.providerHashes?.[provider];
}

/** Resolve display semantics without mistaking an absent rate card for a free model. */
export function getModelPricingStatus(model: Pick<Model<Api>, "cost" | "pricingStatus">): ModelPricingStatus {
	const cost = getEffectiveTokenCost(model.cost);
	if (cost.input !== 0 || cost.output !== 0 || cost.cacheRead !== 0 || cost.cacheWrite !== 0) return "fixed";
	return model.pricingStatus ?? "unknown";
}

/** Factory Droid credit rate in force at a time, and the next dated change to it. */
export interface FactoryDroidCreditRate {
	rate: number;
	/** The earliest later `credit-rates` card that changes `rate`: the rate it sets and when (Unix ms). */
	next?: { rate: number; at: number };
}

/**
 * Factory Droid Standard Credits rate at `timestamp` (Unix ms, default now):
 * the `input` of the `credit-rates` card due then (the latest at or before
 * it, as for cost cards), else the base rate. Undefined for models without a
 * credit rate.
 */
export function getFactoryDroidCreditRate(
	model: Pick<Model, "factoryDroidCredits" | "factoryDroidCreditCards">,
	at?: number,
): FactoryDroidCreditRate | undefined {
	const base = model.factoryDroidCredits;
	if (base === undefined) return undefined;
	const cards = model.factoryDroidCreditCards ?? [];
	// The clock only matters with dated cards: rows without any skip reading it.
	if (cards.length === 0) return { rate: base };
	const timestamp = at ?? Date.now();
	const rate = dueDatedCard(cards, timestamp)?.input ?? base;
	let next: FactoryDroidCreditRate["next"];
	for (const card of cards) {
		const cardRate = card.input ?? base;
		if (card.effectiveFrom > timestamp && cardRate !== rate && !(next && next.at <= card.effectiveFrom)) {
			next = { rate: cardRate, at: card.effectiveFrom };
		}
	}
	return next ? { rate, next } : { rate };
}

/**
 * The base token card in force at `timestamp` (Unix ms, default now): the
 * latest due `timeBased` effective rate, else the row's own legs. Price
 * displays read this rather than the scalar legs, which keep the card current
 * when the row was built while bundles, caches, and long sessions outlive it.
 * Applies no long-context tier or peak/off-peak multiplier.
 */
export function getEffectiveTokenCost(cost: ModelCost, timestamp?: number): ModelCost {
	// Only dated rate cards depend on the time: rows without any skip reading the clock.
	if (!cost.timeBased?.effectiveRates?.length) return cost;
	return dueEffectiveRate(cost.timeBased, timestamp ?? Date.now()) ?? cost;
}

/** The plan rate in force at a time, and the next dated change to it. */
export interface PlanRateAt {
	rate: number;
	/** The earliest later change that alters `rate`: the rate it sets and when (Unix ms). */
	next?: { rate: number; at: number };
}

/** The latest instant a `Date` holds (Unix ms). */
const LATEST_DATE_MS = 8_640_000_000_000_000;

/**
 * `model`'s {@link ModelPlanRate} at `timestamp` (Unix ms, default now): the latest dated change at or before
 * it, else the base rate, with the next change that alters it. A change dated past the `Date` range never takes
 * effect. Undefined for a model without a plan rate.
 */
export function planRateAt(model: Pick<Model, "planRate">, timestamp?: number): PlanRateAt | undefined {
	const planRate: ModelPlanRate | undefined = model.planRate;
	if (planRate === undefined) return undefined;
	const changes = planRate.changes ?? [];
	// Only dated changes depend on the time: rows without any skip reading the clock.
	if (changes.length === 0) return { rate: planRate.rate };
	const at = timestamp ?? Date.now();
	let rate = planRate.rate;
	for (const change of changes) if (change.effectiveFrom <= at) rate = change.rate;
	const next = changes.find(
		change => change.effectiveFrom > at && change.effectiveFrom <= LATEST_DATE_MS && change.rate !== rate,
	);
	return next ? { rate, next: { rate: next.rate, at: next.effectiveFrom } } : { rate };
}

/**
 * Select the effective rate card and prompt-size tier, before recurring tariff
 * multipliers. The tier is that card's tier with the latest start the prompt
 * reaches (dated cards carry their own tiers), and prices the whole request.
 * Equal starts keep the first tier listed. Unquoted legs always price at 0.
 */
export function resolveTokenCost(cost: ModelCost, promptInputTokens: number, timestamp: number | undefined): TokenCost {
	const rates: ModelCost | EffectiveTokenCost =
		(timestamp === undefined ? undefined : dueEffectiveRate(cost.timeBased, timestamp)) ?? cost;
	let tier: LongContextTokenCost | undefined;
	let tierStart = -Infinity;
	for (const candidate of rates.longContext ?? []) {
		const start = longContextTierStart(candidate);
		if (promptInputTokens >= start && start > tierStart) {
			tier = candidate;
			tierStart = start;
		}
	}
	const selected: TokenCost & { unknownLegs?: readonly TokenCostLeg[] } = tier ?? rates;
	const unknownLegs = selected.unknownLegs;
	if (!unknownLegs?.length) return selected;
	const priced: TokenCost = {
		input: selected.input,
		output: selected.output,
		cacheRead: selected.cacheRead,
		cacheWrite: selected.cacheWrite,
	};
	for (const leg of unknownLegs) priced[leg] = 0;
	return priced;
}

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

/** One formatter per IANA zone, reused across requests; `null` marks a zone this runtime does not know. */
const zoneFormatters = new Map<string, Intl.DateTimeFormat | null>();

/** The schedule's zone formatter; `undefined` for UTC (the allocation-free fast path). */
function scheduleZone(schedule: TimeBasedCost): Intl.DateTimeFormat | null | undefined {
	const timezone = schedule.timezone;
	if (!timezone || timezone === "UTC") return undefined;
	let formatter = zoneFormatters.get(timezone);
	if (formatter === undefined) {
		try {
			formatter = new Intl.DateTimeFormat("en-US", {
				timeZone: timezone,
				hourCycle: "h23",
				year: "numeric",
				month: "numeric",
				day: "numeric",
				hour: "numeric",
				minute: "numeric",
			});
		} catch {
			formatter = null;
		}
		zoneFormatters.set(timezone, formatter);
	}
	return formatter;
}

/** Offset of the zone's wall clock from UTC at `timestamp`, in ms (DST-aware). */
function zoneOffsetMs(formatter: Intl.DateTimeFormat, timestamp: number): number {
	let year = 0;
	let month = 1;
	let day = 1;
	let hour = 0;
	let minute = 0;
	for (const part of formatter.formatToParts(timestamp)) {
		if (part.type === "year") year = Number(part.value);
		else if (part.type === "month") month = Number(part.value);
		else if (part.type === "day") day = Number(part.value);
		else if (part.type === "hour") hour = Number(part.value);
		else if (part.type === "minute") minute = Number(part.value);
	}
	const utcMinute = timestamp - (((timestamp % MINUTE_MS) + MINUTE_MS) % MINUTE_MS);
	return Date.UTC(year, month - 1, day, hour, minute) - utcMinute;
}

/** Peak test on a wall-clock timestamp (ms since the epoch on that clock). Epoch day 0 was a Thursday. */
function isPeakWallTime(windows: readonly PeakPricingWindow[], wallMs: number): boolean {
	const day = Math.floor(wallMs / DAY_MS);
	const weekday = (((day + 4) % 7) + 7) % 7;
	const minute = Math.floor((wallMs - day * DAY_MS) / MINUTE_MS);
	for (const window of windows) {
		if (minute >= window.startMinute && minute < window.endMinute && window.weekdays.includes(weekday)) return true;
	}
	return false;
}

type RecurringTariff = TimeBasedCost & { offPeakMultiplier: number; peakWindows: readonly PeakPricingWindow[] };

/**
 * Whether the schedule has an off-peak tariff to apply: both a multiplier in
 * (0, 1] and at least one peak window. Either alone, or an out-of-range
 * multiplier, bills at peak, as the gateway does.
 */
export function hasRecurringTariff(schedule: TimeBasedCost): schedule is RecurringTariff {
	const multiplier = schedule.offPeakMultiplier;
	return multiplier !== undefined && multiplier > 0 && multiplier <= 1 && (schedule.peakWindows?.length ?? 0) > 0;
}

/**
 * Peak windows are wall-clock weekdays/minutes in the schedule's IANA zone
 * (UTC when unset). A zone this runtime cannot resolve bills at peak, as the
 * gateway does.
 */
function isPeakPricingPeriod(schedule: RecurringTariff, timestamp: number): boolean {
	const zone = scheduleZone(schedule);
	if (zone === undefined) return isPeakWallTime(schedule.peakWindows, timestamp);
	if (zone === null) return true;
	return isPeakWallTime(schedule.peakWindows, timestamp + zoneOffsetMs(zone, timestamp));
}

function timeBasedMultiplier(schedule: TimeBasedCost | undefined, timestamp: number | undefined): number {
	if (!schedule || timestamp === undefined || !hasRecurringTariff(schedule)) return 1;
	return isPeakPricingPeriod(schedule, timestamp) ? 1 : schedule.offPeakMultiplier;
}

/** Return the recurring tariff period, independently of its monetary multiplier. */
export function getTimeBasedPricingPeriod(cost: ModelCost, timestamp?: number): "peak" | "off-peak" | undefined {
	const schedule = cost.timeBased;
	if (!schedule || !hasRecurringTariff(schedule)) return undefined;
	return isPeakPricingPeriod(schedule, timestamp ?? Date.now()) ? "peak" : "off-peak";
}

/** Spacing of offset probes; zones never change offset twice within it. */
const OFFSET_PROBE_MS = 6 * 60 * MINUTE_MS;

/**
 * Split `[from, to)` into spans of constant UTC offset. Offsets change on
 * minute boundaries, so each change found between two probes is located to
 * the minute by bisection.
 */
function zoneOffsetSegments(zone: Intl.DateTimeFormat, from: number, to: number): { start: number; offset: number }[] {
	const segments = [{ start: from, offset: zoneOffsetMs(zone, from) }];
	let probed = from;
	while (probed < to) {
		const at = Math.min(probed + OFFSET_PROBE_MS, to);
		const current = segments[segments.length - 1]!.offset;
		const offset = zoneOffsetMs(zone, at);
		if (offset !== current) {
			let lo = probed - (probed % MINUTE_MS);
			let hi = at + ((MINUTE_MS - (at % MINUTE_MS)) % MINUTE_MS);
			while (hi - lo > MINUTE_MS) {
				const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
				if (zoneOffsetMs(zone, mid) === current) lo = mid;
				else hi = mid;
			}
			segments.push({ start: hi, offset });
		}
		probed = at;
	}
	return segments;
}

/** Return the next actual peak/off-peak change strictly after the Unix-ms timestamp. */
export function getNextTimeBasedPricingTransition(cost: ModelCost, timestamp?: number): number | undefined {
	const schedule = cost.timeBased;
	if (!schedule || !hasRecurringTariff(schedule)) return undefined;
	const zone = scheduleZone(schedule);
	// An unresolvable zone always bills at peak: nothing ever changes.
	if (zone === null) return undefined;
	const now = timestamp ?? Date.now();
	let next = Infinity;
	const consider = (candidate: number, horizon: number) => {
		if (candidate <= now || candidate > horizon || candidate >= next) return;
		// Overlapping/touching windows can hide an edge, including at midnight.
		if (isPeakPricingPeriod(schedule, candidate - 1) !== isPeakPricingPeriod(schedule, candidate)) next = candidate;
	};
	/** Consider every window edge whose wall-clock time falls in `[wallFrom, wallTo)`, shifted back to UTC by `offset`. */
	const considerEdges = (wallFrom: number, wallTo: number, offset: number, horizon: number) => {
		for (let day = Math.floor(wallFrom / DAY_MS); day * DAY_MS < wallTo; day++) {
			const weekday = (((day + 4) % 7) + 7) % 7;
			for (const window of schedule.peakWindows) {
				if (!window.weekdays.includes(weekday)) continue;
				for (const minute of [window.startMinute, window.endMinute]) {
					const wall = day * DAY_MS + minute * MINUTE_MS;
					if (wall >= wallFrom && wall < wallTo) consider(wall - offset, horizon);
				}
			}
		}
	};
	if (!zone) {
		// All changes occur at window edges; one UTC week covers the recurrence.
		const horizon = now + 7 * DAY_MS;
		considerEdges(Math.floor(now / DAY_MS) * DAY_MS, horizon + 1, 0, horizon);
	} else {
		// Wall time is UTC plus a piecewise-constant offset, so the period can
		// change only at a window edge inside a constant-offset span, or where the
		// offset itself changes (a skipped or repeated hour). One wall-clock week
		// plus any offset shift fits in eight days.
		const horizon = now + 8 * DAY_MS;
		const segments = zoneOffsetSegments(zone, now, horizon);
		for (let index = 0; index < segments.length; index++) {
			const { start, offset } = segments[index]!;
			const end = segments[index + 1]?.start ?? horizon + 1;
			if (index > 0) consider(start, horizon);
			considerEdges(start + offset, end + offset, offset, horizon);
		}
	}
	return next === Infinity ? undefined : next;
}

/** Price a fully uncached prompt at its request timestamp (Unix ms); scheduled prices default to now. */
export function calculateUncachedInputCost(cost: ModelCost, promptInputTokens: number, timestamp?: number): number {
	const pricingTimestamp = cost.timeBased ? (timestamp ?? Date.now()) : undefined;
	const rates = resolveTokenCost(cost, promptInputTokens, pricingTimestamp);
	return (rates.input / 1_000_000) * promptInputTokens * timeBasedMultiplier(cost.timeBased, pricingTimestamp);
}

/** Price usage at its request timestamp (Unix ms); only scheduled prices default to now. */
export function calculateUsageCost(cost: ModelCost, usage: Usage, timestamp?: number): Usage["cost"] {
	const orchestration = usage.orchestration;
	const promptInputTokens =
		usage.input + usage.cacheRead + usage.cacheWrite + (orchestration?.input ?? 0) + (orchestration?.cacheRead ?? 0);
	const pricingTimestamp = cost.timeBased ? (timestamp ?? Date.now()) : undefined;
	const rates = resolveTokenCost(cost, promptInputTokens, pricingTimestamp);
	const multiplier = timeBasedMultiplier(cost.timeBased, pricingTimestamp);
	usage.cost.input = (rates.input / 1000000) * (usage.input + (orchestration?.input ?? 0)) * multiplier;
	usage.cost.output = (rates.output / 1000000) * (usage.output + (orchestration?.output ?? 0)) * multiplier;
	usage.cost.cacheRead =
		(rates.cacheRead / 1000000) * (usage.cacheRead + (orchestration?.cacheRead ?? 0)) * multiplier;
	usage.cost.cacheWrite = cacheWriteCost(rates, usage) * multiplier;
	usage.cost.total = usage.cost.input + usage.cost.output + usage.cost.cacheRead + usage.cost.cacheWrite;
	return usage.cost;
}

/** Price usage at its request timestamp (Unix ms); preserve the resulting monetary amounts for display. */
export function calculateCost<TApi extends Api>(model: Model<TApi>, usage: Usage, timestamp?: number): Usage["cost"] {
	return calculateUsageCost(model.cost, usage, timestamp);
}

/**
 * Price cache-write tokens, honoring the TTL breakdown when the provider reports one.
 *
 * `rates.cacheWrite` is the 5-minute write rate (Anthropic bills 5m writes at
 * 1.25x base input). When `usage.cttl` is present the write can mix 5m and 1h
 * breakpoints, and 1h writes bill at 2x base input, so each component is
 * priced at its own rate instead of the flat 5m rate. Deriving 1h from
 * `input * 2` (Anthropic's published multiplier) is model-independent and
 * stays correct even for legacy entries whose stored
 * `cacheWrite` scalar drifts from 1.25x input. Providers that omit `cttl`
 * (everyone but Anthropic) keep the flat-rate calculation.
 *
 * The breakdown is documented to sum to `usage.cacheWrite`, but the two are written
 * from independent wire fields (`cache_creation` vs `cache_creation_input_tokens`),
 * so any unattributed remainder is priced at the flat rate instead of being dropped:
 * a partial or stale breakdown must never make write tokens free.
 */
function cacheWriteCost(rates: TokenCost, usage: Usage): number {
	const rate5m = rates.cacheWrite / 1000000;
	const cttl = usage.cttl;
	if (!cttl) return rate5m * usage.cacheWrite;
	const fiveMinute = cttl.ephemeral5m ?? 0;
	const oneHour = cttl.ephemeral1h ?? 0;
	const residual = Math.max(0, usage.cacheWrite - fiveMinute - oneHour);
	return rate5m * (fiveMinute + residual) + ((rates.input * 2) / 1000000) * oneHour;
}

/**
 * Check if two models are equal by comparing both their id and provider.
 * Returns false if either model is null or undefined.
 */
export function modelsAreEqual<TApi extends Api>(
	a: Model<TApi> | null | undefined,
	b: Model<TApi> | null | undefined,
): boolean {
	if (!a || !b) return false;
	return a.id === b.id && a.provider === b.provider;
}

function singleRoutingOnly(routing: unknown): string | undefined {
	if (!routing || typeof routing !== "object" || !("only" in routing) || !Array.isArray(routing.only)) {
		return undefined;
	}
	if (routing.only.length !== 1) return undefined;
	const upstream = routing.only[0];
	return typeof upstream === "string" && upstream ? upstream : undefined;
}

/**
 * The single upstream an aggregator model (OpenRouter, Vercel AI Gateway) is pinned to.
 * Undefined when the model is unpinned or routed across several upstreams.
 */
export function getUpstreamPin(model: Model<Api>): string | undefined {
	const compat = model.compat;
	if (!compat || typeof compat !== "object") return undefined;
	if (modelMatchesHost(model, "vercelAIGateway") && "vercelGatewayRouting" in compat) {
		return singleRoutingOnly(compat.vercelGatewayRouting);
	}
	if (modelMatchesHost(model, "openrouter") && "openRouterRouting" in compat) {
		return singleRoutingOnly(compat.openRouterRouting);
	}
	return undefined;
}

/** {@link modelsAreEqual} that also tells apart one model pinned to different upstreams. */
export function routedModelsAreEqual(a: Model<Api> | null | undefined, b: Model<Api> | null | undefined): boolean {
	if (!a || !b) return false;
	return a === b || (modelsAreEqual(a, b) && getUpstreamPin(a) === getUpstreamPin(b));
}
