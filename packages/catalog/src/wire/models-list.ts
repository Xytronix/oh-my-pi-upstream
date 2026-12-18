/**
 * Shared `/v1/models` row metadata codec (OpenRouter / Bifrost `schemas.Model`
 * shape), used by the auth gateway to export catalog rows and by discovery to
 * import them. Both directions follow one contract:
 *
 * - Every field is optional and present only when a source published it;
 *   nothing is derived or guessed. Published `false`, `0`, and `[]` are values.
 * - Prices are plain decimal strings (never exponent notation). Token legs
 *   (`prompt`, `completion`, `input_cache_read`, `input_cache_write`,
 *   `internal_reasoning`, and every `long_context` / `effective_rates` leg) are
 *   USD per token; `request`, `image`, and `web_search` are USD per request,
 *   image, and search. A quoted `"0"` is a known free rate; an absent leg is
 *   unknown.
 * - `long_context` is a list of tiers in strictly ascending threshold order;
 *   a request is billed wholly at the highest tier whose `input_threshold`
 *   its prompt exceeds (or reaches, when `input_threshold_inclusive`).
 *   `time_based.peak_windows` (weekdays with Sunday = 0, inclusive start and
 *   exclusive end minute) are local to the IANA `timezone` (UTC when absent);
 *   outside them token rates are multiplied by `off_peak_multiplier`.
 *   `effective_rates` are dated rate cards (`effective_from` ISO UTC, their own
 *   quoted legs and `long_context`) replacing the base card from that instant;
 *   the top-level legs and `long_context` are the card in force when the row
 *   was built.
 */
import { type Effort, THINKING_EFFORTS } from "../effort";
import { isTimeBasedCost, sortLongContextTiers } from "../pricing";
import type {
	EffectiveTokenCost,
	LongContextTokenCost,
	ModelCost,
	PeakPricingWindow,
	PublishedBenchmarks,
	PublishedDefaultParameters,
	PublishedModelMetadata,
	PublishedPerRequestLimits,
	PublishedReasoning,
	PublishedTopProvider,
	TimeBasedCost,
	TokenCost,
	TokenCostLeg,
} from "../types";
import { isRecord } from "../utils";

export interface WireTokenLegs {
	prompt?: string;
	completion?: string;
	input_cache_read?: string;
	input_cache_write?: string;
}

export interface WireLongContextPricing extends WireTokenLegs {
	input_threshold: number;
	input_threshold_inclusive?: boolean;
}

export interface WireEffectiveRate extends WireTokenLegs {
	effective_from: string;
	long_context?: WireLongContextPricing[];
}

export interface WireTimeBasedPricing {
	off_peak_multiplier?: number;
	peak_windows?: { weekdays: number[]; start_minute: number; end_minute: number }[];
	/** IANA zone the peak windows are local to; absent or empty means UTC. */
	timezone?: string;
	effective_rates?: WireEffectiveRate[];
}

export interface WireModelPricing extends WireTokenLegs {
	internal_reasoning?: string;
	request?: string;
	image?: string;
	web_search?: string;
	long_context?: WireLongContextPricing[];
	time_based?: WireTimeBasedPricing;
}

export interface WireReasoning {
	supported_efforts?: Effort[];
	default_effort?: Effort;
	mandatory?: boolean;
	default_enabled?: boolean;
}

export interface WireDefaultParameters {
	temperature?: number;
	top_p?: number;
	frequency_penalty?: number;
}

export interface WireBenchmarks {
	intelligence?: number;
	coding?: number;
	agentic?: number;
	output_tokens_per_second?: number;
	source?: string;
}

/** Native judge routing metadata; never inferred from chat or media rows. */
export interface WireJudgmentFields {
	expected_response_model?: string;
}

/** Descriptive row fields carried verbatim from {@link PublishedModelMetadata}. */
export interface WirePublishedFields {
	created?: number;
	is_deprecated?: boolean;
	canonical_slug?: string;
	hugging_face_id?: string;
	normalized_name?: string;
	default_parameters?: WireDefaultParameters;
	supported_methods?: string[];
	benchmarks?: WireBenchmarks;
	top_provider?: { context_length?: number; max_completion_tokens?: number; is_moderated?: boolean };
	per_request_limits?: { prompt_tokens?: number; completion_tokens?: number };
}

/** Architecture extras beyond `input_modalities`, from {@link PublishedModelMetadata}. */
export interface WireArchitectureExtras {
	output_modalities?: string[];
	modality?: string;
	tokenizer?: string;
	instruct_type?: string;
}

const TOKEN_LEGS: readonly (readonly [TokenCostLeg, keyof WireTokenLegs])[] = [
	["input", "prompt"],
	["output", "completion"],
	["cacheRead", "input_cache_read"],
	["cacheWrite", "input_cache_write"],
];

/**
 * Decimal-point positions any finite JS number can occupy after a price unit
 * shift: the largest double has 309 integer digits and the smallest subnormal
 * sits 324 places right of the point, widened by the 6-digit per-million shift
 * and 17 significant digits. Inputs outside this span are not representable
 * rates, so they are rejected before any padding is allocated.
 */
const MAX_POINT_POSITION = 309 + 6;
const MIN_POINT_POSITION = -(324 + 6 + 17);
/** A decimal numeral longer than this cannot be a representable rate. */
const MAX_NUMERAL_LENGTH = 400;

/**
 * Moves the decimal point of a finite non-negative number `places` digits
 * (negative = left) in its shortest round-trip representation, so the result
 * is exact rather than carrying binary rounding noise (`0.3 / 1e6` →
 * `"0.0000003"`, not `"3e-7"` or `"2.9999999999999997e-7"`). Returns
 * undefined for malformed input or a value whose decimal point would fall
 * outside the range a JS number can represent.
 */
export function shiftDecimal(value: number | string, places: number): string | undefined {
	if (typeof value === "number" && (!Number.isFinite(value) || value < 0)) return undefined;
	const text = typeof value === "number" ? value.toString() : value.trim();
	if (text.length > MAX_NUMERAL_LENGTH) return undefined;
	const match = /^\+?(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text);
	if (!match || (match[1] === "" && (match[2] ?? "") === "")) return undefined;
	const whole = match[1] ?? "";
	const fraction = match[2] ?? "";
	const digits = (whole + fraction).replace(/^0+(?=\d)/, "");
	// A zero is zero at any exponent; answer before measuring or padding.
	if (/^0*$/.test(digits)) return "0";
	const leadingZeros = (whole + fraction).length - digits.length;
	const exponent = Number(match[3] ?? "0");
	const point = whole.length - leadingZeros + exponent + places;
	if (!Number.isSafeInteger(point) || point < MIN_POINT_POSITION || point > MAX_POINT_POSITION) return undefined;
	let out: string;
	if (point <= 0) out = `0.${"0".repeat(-point)}${digits}`;
	else if (point >= digits.length) out = digits + "0".repeat(point - digits.length);
	else out = `${digits.slice(0, point)}.${digits.slice(point)}`;
	if (out.includes(".")) out = out.replace(/0+$/, "").replace(/\.$/, "");
	return out.replace(/^0+(?=\d)/, "");
}

/** A published leg: a finite, non-negative number or numeric string. */
function publishedRate(value: unknown): number | string | undefined {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : undefined;
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	const n = Number(trimmed);
	return trimmed !== "" && Number.isFinite(n) && n >= 0 ? trimmed : undefined;
}

/**
 * Wire leg → number after shifting `places` decimal positions. Undefined when
 * unpublished, or when the scaled value overflows or a nonzero rate underflows
 * to 0 (which would read as a fake free rate).
 */
function rateFromWire(value: unknown, places: number): number | undefined {
	const rate = publishedRate(value);
	if (rate === undefined) return undefined;
	const shifted = shiftDecimal(rate, places);
	if (shifted === undefined) return undefined;
	const n = Number(shifted);
	if (!Number.isFinite(n) || (n === 0 && shifted !== "0")) return undefined;
	return n;
}

/** Number → wire decimal string after shifting `places` positions (per-million → per-token is `-6`). */
function rateToWire(rate: number | undefined, places: number): string | undefined {
	return typeof rate === "number" && Number.isFinite(rate) && rate >= 0 ? shiftDecimal(rate, places) : undefined;
}

/** A priced card: numeric legs plus the legs its source did not quote. */
type PricedCard = TokenCost & { unknownLegs?: readonly TokenCostLeg[] };

function cardToWire(card: PricedCard, allUnknown = false): WireTokenLegs {
	const legs: WireTokenLegs = {};
	if (allUnknown) return legs;
	for (const [leg, key] of TOKEN_LEGS) {
		if (card.unknownLegs?.includes(leg)) continue;
		const value = rateToWire(card[leg], -6);
		if (value !== undefined) legs[key] = value;
	}
	return legs;
}

/** Plural `/models` spellings of the cache legs some providers publish. */
const CACHE_LEG_ALIASES: Partial<Record<keyof WireTokenLegs, string>> = {
	input_cache_read: "input_cache_reads",
	input_cache_write: "input_cache_writes",
};

/**
 * Wire token legs → numeric legs (0 when unquoted) plus the unquoted legs.
 * `places` is the decimal shift to per-million (6 for per-token quotes).
 */
function cardFromWire(value: Record<string, unknown>, places = 6): { card: TokenCost; unknownLegs: TokenCostLeg[] } {
	const card: TokenCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const unknownLegs: TokenCostLeg[] = [];
	for (const [leg, key] of TOKEN_LEGS) {
		// Providers quoting cache legs in the plural (`input_cache_reads`, Inception) count as priced.
		const rate = rateFromWire(value[key] ?? value[CACHE_LEG_ALIASES[key] ?? key], places);
		if (rate === undefined) unknownLegs.push(leg);
		else card[leg] = rate;
	}
	return { card, unknownLegs };
}

function longContextToWire(tiers: readonly LongContextTokenCost[]): WireLongContextPricing[] {
	return tiers.map(tier => ({
		input_threshold: tier.inputThreshold,
		...(tier.inputThresholdInclusive !== undefined && { input_threshold_inclusive: tier.inputThresholdInclusive }),
		...cardToWire(tier),
	}));
}

function timeBasedToWire(schedule: TimeBasedCost): WireTimeBasedPricing | undefined {
	const wire: WireTimeBasedPricing = {};
	if (schedule.offPeakMultiplier !== undefined) wire.off_peak_multiplier = schedule.offPeakMultiplier;
	if (schedule.peakWindows) {
		wire.peak_windows = schedule.peakWindows.map(window => ({
			weekdays: [...window.weekdays],
			start_minute: window.startMinute,
			end_minute: window.endMinute,
		}));
	}
	if (schedule.timezone) wire.timezone = schedule.timezone;
	if (schedule.effectiveRates && schedule.effectiveRates.length > 0) {
		wire.effective_rates = schedule.effectiveRates.map(rate => ({
			effective_from: new Date(rate.effectiveFrom).toISOString(),
			...cardToWire(rate),
			...(rate.longContext && rate.longContext.length > 0 && { long_context: longContextToWire(rate.longContext) }),
		}));
	}
	return Object.keys(wire).length > 0 ? wire : undefined;
}

/** The dated card in force at `timestamp`, if any. */
function effectiveRateInForce(schedule: TimeBasedCost | undefined, timestamp: number): EffectiveTokenCost | undefined {
	let current: EffectiveTokenCost | undefined;
	for (const rate of schedule?.effectiveRates ?? []) {
		if (rate.effectiveFrom <= timestamp && (!current || rate.effectiveFrom > current.effectiveFrom)) current = rate;
	}
	return current;
}

/**
 * Catalog cost → wire `pricing`. The top-level token legs and `long_context`
 * are the card in force at `timestamp` (a started dated card, else the base
 * card); unknown legs are omitted and a known `0` is exported as `"0"`. The
 * schedule and per-unit legs are exported independently of the base card.
 * Returns undefined when nothing is known.
 */
export function modelCostToWirePricing(cost: ModelCost | undefined, timestamp: number): WireModelPricing | undefined {
	if (!cost || typeof cost !== "object") return undefined;
	const inForce = effectiveRateInForce(cost.timeBased, timestamp);
	const pricing: WireModelPricing = inForce ? cardToWire(inForce) : cardToWire(cost, cost.unknown === true);
	const tiers = inForce ? inForce.longContext : cost.longContext;
	if (tiers && tiers.length > 0) pricing.long_context = longContextToWire(tiers);
	const timeBased = cost.timeBased && timeBasedToWire(cost.timeBased);
	if (timeBased) pricing.time_based = timeBased;
	const internalReasoning = rateToWire(cost.internalReasoning, -6);
	if (internalReasoning !== undefined) pricing.internal_reasoning = internalReasoning;
	const request = rateToWire(cost.perRequest, 0);
	if (request !== undefined) pricing.request = request;
	const image = rateToWire(cost.perImage, 0);
	if (image !== undefined) pricing.image = image;
	const webSearch = rateToWire(cost.perWebSearch, 0);
	if (webSearch !== undefined) pricing.web_search = webSearch;
	return Object.keys(pricing).length > 0 ? pricing : undefined;
}

/** Every valid published tier, legs quoted or not, in canonical ascending order. */
function longContextFromWire(value: unknown): LongContextTokenCost[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const tiers: LongContextTokenCost[] = [];
	for (const entry of value) {
		if (!isRecord(entry)) continue;
		const threshold = entry.input_threshold;
		if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) continue;
		const inclusive = entry.input_threshold_inclusive;
		const { card, unknownLegs } = cardFromWire(entry);
		// A tier that quotes no leg carries no price at all.
		if (unknownLegs.length === TOKEN_LEGS.length) continue;
		tiers.push({
			inputThreshold: threshold,
			...(typeof inclusive === "boolean" && { inputThresholdInclusive: inclusive }),
			...card,
			...(unknownLegs.length > 0 && { unknownLegs }),
		});
	}
	return tiers.length > 0 ? sortLongContextTiers(tiers) : undefined;
}

/** An IANA zone the runtime can resolve; `"Local"` names the host's zone, not the source's. */
function isResolvableTimeZone(zone: string): boolean {
	if (zone === "Local") return false;
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: zone });
		return true;
	} catch {
		return false;
	}
}

/**
 * Wire `time_based` → schedule. Invalid windows are skipped one by one; an
 * unresolvable time zone drops only the off-peak schedule (multiplier,
 * windows, zone) and keeps the dated cards, matching Bifrost's decoder.
 */
function timeBasedFromWire(value: unknown): TimeBasedCost | undefined {
	if (!isRecord(value)) return undefined;
	const schedule: {
		offPeakMultiplier?: number;
		peakWindows?: PeakPricingWindow[];
		timezone?: string;
		effectiveRates?: EffectiveTokenCost[];
	} = {};
	const zone = value.timezone;
	const offPeakUsable =
		zone === undefined || zone === null || zone === "" || (typeof zone === "string" && isResolvableTimeZone(zone));
	if (offPeakUsable) {
		const multiplier = value.off_peak_multiplier;
		if (typeof multiplier === "number" && Number.isFinite(multiplier) && multiplier >= 0) {
			schedule.offPeakMultiplier = multiplier;
		}
		if (Array.isArray(value.peak_windows)) {
			schedule.peakWindows = value.peak_windows
				.map(window =>
					isRecord(window)
						? { weekdays: window.weekdays, startMinute: window.start_minute, endMinute: window.end_minute }
						: undefined,
				)
				.filter((window): window is PeakPricingWindow =>
					isTimeBasedCost({ offPeakMultiplier: 1, peakWindows: [window] }),
				);
		}
		if (
			typeof zone === "string" &&
			zone !== "" &&
			(schedule.offPeakMultiplier !== undefined || schedule.peakWindows)
		) {
			schedule.timezone = zone;
		}
	}
	if (Array.isArray(value.effective_rates)) {
		const seen = new Set<number>();
		const rates: EffectiveTokenCost[] = [];
		for (const rate of value.effective_rates) {
			if (!isRecord(rate) || typeof rate.effective_from !== "string") continue;
			const effectiveFrom = Date.parse(rate.effective_from);
			if (!Number.isSafeInteger(effectiveFrom) || seen.has(effectiveFrom)) continue;
			const { card, unknownLegs } = cardFromWire(rate);
			const longContext = longContextFromWire(rate.long_context);
			if (unknownLegs.length === TOKEN_LEGS.length && !longContext) continue;
			seen.add(effectiveFrom);
			rates.push({
				effectiveFrom,
				...card,
				...(unknownLegs.length > 0 && { unknownLegs }),
				...(longContext && { longContext }),
			});
		}
		if (rates.length > 0) schedule.effectiveRates = rates.sort((a, b) => a.effectiveFrom - b.effectiveFrom);
	}
	return isTimeBasedCost(schedule) ? schedule : undefined;
}

/**
 * Realtime voice families by model name (an id's last segment): OpenAI `gpt-realtime*`, xAI's voice
 * agents, and Gemini Live and native-audio sessions. Transcription variants are told apart by modality.
 */
const REALTIME_MODEL_NAME =
	/^(?:gpt-realtime|grok-voice-latest$|grok-voice-think-|gemini-.+-(?:live|native-audio)(?:-|$))/;

/**
 * True when a `/v1/models` row is a realtime voice session, which `/live` opens over `/v1/realtime`
 * itself, so it is never a chat row. Published modalities must take and return audio; then a realtime
 * model name decides, or audio as the only published input and output (Opera's voice call, whose name
 * names no family). A row's declared `kind` is stronger evidence the caller checks first.
 */
export function isRealtimeVoiceRow(
	id: string,
	modalities: { readonly input: ReadonlySet<unknown>; readonly output: ReadonlySet<unknown> },
): boolean {
	const { input, output } = modalities;
	if ((input.size > 0 && !input.has("audio")) || (output.size > 0 && !output.has("audio"))) return false;
	if (REALTIME_MODEL_NAME.test(id.slice(id.lastIndexOf("/") + 1))) return true;
	return input.size > 0 && !input.has("text") && output.size > 0 && !output.has("text");
}

/**
 * Wire `pricing` → catalog cost (per-million token rates, per-unit legs as
 * published). Token legs are USD per token unless the object declares
 * `unit: "per_million_tokens"`; any other declared unit prices nothing. A
 * quoted leg, `"0"` included, is authoritative; an absent,
 * negative (OpenRouter's `-1` dynamic sentinel), non-numeric, or unrepresentable
 * leg is unknown and listed in `unknownLegs` (all four → the `unknown`
 * placeholder), on the base card, every long-context tier, and every dated
 * card alike. Returns undefined when nothing at all is published.
 */
export function wirePricingToModelCost(pricing: unknown): ModelCost | undefined {
	if (!isRecord(pricing)) return undefined;
	const unit = pricing.unit;
	if (unit !== undefined && unit !== "per_token" && unit !== "per_million_tokens") return undefined;
	const tokenPlaces = unit === "per_million_tokens" ? 0 : 6;
	const { card, unknownLegs } = cardFromWire(pricing, tokenPlaces);
	const cost: ModelCost = { ...card };
	if (unknownLegs.length === TOKEN_LEGS.length) cost.unknown = true;
	else if (unknownLegs.length > 0) cost.unknownLegs = unknownLegs;

	const internalReasoning = rateFromWire(pricing.internal_reasoning, tokenPlaces);
	if (internalReasoning !== undefined) cost.internalReasoning = internalReasoning;
	const perRequest = rateFromWire(pricing.request, 0);
	if (perRequest !== undefined) cost.perRequest = perRequest;
	const perImage = rateFromWire(pricing.image, 0);
	if (perImage !== undefined) cost.perImage = perImage;
	const perWebSearch = rateFromWire(pricing.web_search, 0);
	if (perWebSearch !== undefined) cost.perWebSearch = perWebSearch;
	const longContext = longContextFromWire(pricing.long_context);
	if (longContext) cost.longContext = longContext;
	const timeBased = timeBasedFromWire(pricing.time_based);
	if (timeBased) cost.timeBased = timeBased;

	const published =
		cost.unknown !== true ||
		cost.internalReasoning !== undefined ||
		cost.perRequest !== undefined ||
		cost.perImage !== undefined ||
		cost.perWebSearch !== undefined ||
		cost.longContext !== undefined ||
		cost.timeBased !== undefined;
	return published ? cost : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
	return Array.isArray(value) && value.every(entry => typeof entry === "string") ? [...value] : undefined;
}

function compact<T extends object>(value: T): T | undefined {
	return Object.values(value).some(entry => entry !== undefined) ? value : undefined;
}

function dropUndefined<T extends object>(value: T): T {
	for (const key of Object.keys(value) as (keyof T)[]) if (value[key] === undefined) delete value[key];
	return value;
}

function asEffort(value: unknown): Effort | undefined {
	return typeof value === "string" ? THINKING_EFFORTS.find(effort => effort === value.toLowerCase()) : undefined;
}

/** Wire `reasoning` object → {@link PublishedReasoning}; undefined when absent. */
export function wireReasoningFromRow(row: Record<string, unknown>): PublishedReasoning | undefined {
	if (!isRecord(row.reasoning)) return undefined;
	const reasoning = row.reasoning;
	const listed = Array.isArray(reasoning.supported_efforts)
		? new Set(reasoning.supported_efforts.map(asEffort).filter(effort => effort !== undefined))
		: undefined;
	return dropUndefined<PublishedReasoning>({
		supportedEfforts: listed ? THINKING_EFFORTS.filter(effort => listed.has(effort)) : undefined,
		defaultEffort: asEffort(reasoning.default_effort),
		mandatory: typeof reasoning.mandatory === "boolean" ? reasoning.mandatory : undefined,
		defaultEnabled: typeof reasoning.default_enabled === "boolean" ? reasoning.default_enabled : undefined,
	});
}

/** {@link PublishedReasoning} → wire `reasoning` object. */
export function publishedReasoningToWire(reasoning: PublishedReasoning): WireReasoning {
	return dropUndefined<WireReasoning>({
		supported_efforts: reasoning.supportedEfforts && [...reasoning.supportedEfforts],
		default_effort: reasoning.defaultEffort,
		mandatory: reasoning.mandatory,
		default_enabled: reasoning.defaultEnabled,
	});
}

/** Wire row descriptive fields → {@link PublishedModelMetadata}; undefined when none are published. */
export function wireRowToPublishedMetadata(row: Record<string, unknown>): PublishedModelMetadata | undefined {
	const architecture = isRecord(row.architecture) ? row.architecture : {};
	const defaults = isRecord(row.default_parameters) ? row.default_parameters : undefined;
	const bench = isRecord(row.benchmarks) ? row.benchmarks : undefined;
	const top = isRecord(row.top_provider) ? row.top_provider : undefined;
	const limits = isRecord(row.per_request_limits) ? row.per_request_limits : undefined;
	const perRequestLimits: PublishedPerRequestLimits | undefined =
		limits &&
		compact(
			dropUndefined({
				promptTokens: finiteNumber(limits.prompt_tokens),
				completionTokens: finiteNumber(limits.completion_tokens),
			}),
		);
	const defaultParameters: PublishedDefaultParameters | undefined =
		defaults &&
		compact(
			dropUndefined({
				temperature: finiteNumber(defaults.temperature),
				topP: finiteNumber(defaults.top_p),
				frequencyPenalty: finiteNumber(defaults.frequency_penalty),
			}),
		);
	const benchmarks: PublishedBenchmarks | undefined =
		bench &&
		compact(
			dropUndefined({
				intelligence: finiteNumber(bench.intelligence),
				coding: finiteNumber(bench.coding),
				agentic: finiteNumber(bench.agentic),
				outputTokensPerSecond: finiteNumber(bench.output_tokens_per_second),
				source: nonEmptyString(bench.source),
			}),
		);
	const topProvider: PublishedTopProvider | undefined =
		top &&
		compact(
			dropUndefined({
				contextLength: finiteNumber(top.context_length),
				maxCompletionTokens: finiteNumber(top.max_completion_tokens),
				isModerated: typeof top.is_moderated === "boolean" ? top.is_moderated : undefined,
			}),
		);
	const created = finiteNumber(row.created);
	return compact(
		dropUndefined<PublishedModelMetadata>({
			created: created !== undefined && created >= 0 ? created : undefined,
			deprecated: typeof row.is_deprecated === "boolean" ? row.is_deprecated : undefined,
			canonicalSlug: nonEmptyString(row.canonical_slug),
			huggingFaceId: nonEmptyString(row.hugging_face_id),
			normalizedName: nonEmptyString(row.normalized_name),
			defaultParameters,
			supportedMethods: stringList(row.supported_methods),
			modality: nonEmptyString(architecture.modality),
			tokenizer: nonEmptyString(architecture.tokenizer),
			instructType: nonEmptyString(architecture.instruct_type),
			outputModalities: stringList(architecture.output_modalities),
			supportedParameters: stringList(row.supported_parameters),
			reasoning: wireReasoningFromRow(row),
			benchmarks,
			topProvider,
			perRequestLimits,
		}),
	);
}

/** {@link PublishedModelMetadata} → wire row descriptive fields. */
export function publishedMetadataToWireFields(metadata: PublishedModelMetadata | undefined): WirePublishedFields {
	if (!metadata) return {};
	const defaults = metadata.defaultParameters;
	const bench = metadata.benchmarks;
	const top = metadata.topProvider;
	return dropUndefined<WirePublishedFields>({
		created: metadata.created,
		is_deprecated: metadata.deprecated,
		canonical_slug: metadata.canonicalSlug,
		hugging_face_id: metadata.huggingFaceId,
		normalized_name: metadata.normalizedName,
		default_parameters:
			defaults &&
			dropUndefined({
				temperature: defaults.temperature,
				top_p: defaults.topP,
				frequency_penalty: defaults.frequencyPenalty,
			}),
		supported_methods: metadata.supportedMethods && [...metadata.supportedMethods],
		benchmarks:
			bench &&
			dropUndefined({
				intelligence: bench.intelligence,
				coding: bench.coding,
				agentic: bench.agentic,
				output_tokens_per_second: bench.outputTokensPerSecond,
				source: bench.source,
			}),
		top_provider:
			top &&
			dropUndefined({
				context_length: top.contextLength,
				max_completion_tokens: top.maxCompletionTokens,
				is_moderated: top.isModerated,
			}),
		per_request_limits:
			metadata.perRequestLimits &&
			dropUndefined({
				prompt_tokens: metadata.perRequestLimits.promptTokens,
				completion_tokens: metadata.perRequestLimits.completionTokens,
			}),
	});
}

/** {@link PublishedModelMetadata} → `architecture` extras. */
export function publishedMetadataToWireArchitecture(
	metadata: PublishedModelMetadata | undefined,
): WireArchitectureExtras {
	if (!metadata) return {};
	return dropUndefined<WireArchitectureExtras>({
		output_modalities: metadata.outputModalities && [...metadata.outputModalities],
		modality: metadata.modality,
		tokenizer: metadata.tokenizer,
		instruct_type: metadata.instructType,
	});
}
