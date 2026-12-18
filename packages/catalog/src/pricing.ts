import { type } from "@oh-my-pi/omptype";
import type {
	EffectiveTokenCost,
	LongContextTokenCost,
	ModelCost,
	TimeBasedCost,
	TokenCost,
	TokenCostLeg,
} from "./types";
import { isRecord, utcInstant } from "./utils";

// Schedules are also checked on in-memory discovery output, where absent optionals may be explicit `undefined`.
const Rate = type("number >= 0");
const Rates = type({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate });
const TOKEN_COST_LEGS: readonly TokenCostLeg[] = ["input", "output", "cacheRead", "cacheWrite"];
const UnknownLegs = type("('input' | 'output' | 'cacheRead' | 'cacheWrite')[]").narrow(
	legs => new Set(legs).size === legs.length,
);
const LongContext = Rates.and({
	inputThreshold: "number > 0",
	"inputThresholdInclusive?": "boolean | undefined",
	"unknownLegs?": UnknownLegs.or("undefined"),
});
/**
 * Non-empty canonical tier lists have strictly ascending thresholds. Duplicate
 * thresholds are ambiguous even when their inclusivity differs.
 */
export const LongContextTiersShape = LongContext.array()
	.atLeastLength(1)
	.narrow(tiers => {
		for (let i = 1; i < tiers.length; i++) {
			if (tiers[i - 1]!.inputThreshold >= tiers[i]!.inputThreshold) return false;
		}
		return true;
	});
const PeakWindow = type({
	weekdays: type("0 <= number.integer <= 6").array().atLeastLength(1),
	startMinute: "number.integer >= 0",
	endMinute: "number.integer <= 1440",
}).narrow(window => new Set(window.weekdays).size === window.weekdays.length && window.startMinute < window.endMinute);
const EffectiveRate = Rates.and({
	// The `Date` range.
	effectiveFrom: "-8640000000000000 <= number.integer <= 8640000000000000",
	"unknownLegs?": UnknownLegs.or("undefined"),
	"longContext?": LongContextTiersShape.or("undefined"),
});
/** Serialized time-based pricing schedule, as cached model rows carry it. */
export const TimeBasedCostShape = type({
	"offPeakMultiplier?": Rate.or("undefined"),
	"peakWindows?": PeakWindow.array().or("undefined"),
	"timezone?": "string | undefined",
	"effectiveRates?": EffectiveRate.array().or("undefined"),
}).narrow(cost =>
	cost.effectiveRates === undefined
		? cost.offPeakMultiplier !== undefined || cost.peakWindows !== undefined
		: new Set(cost.effectiveRates.map(rate => rate.effectiveFrom)).size === cost.effectiveRates.length,
);

function positive(value: number): boolean {
	return Number.isFinite(value) && value > 0;
}

/** True when any base rate of the card is a finite positive number. */
export function hasTokenPrice(cost: ModelCost): boolean {
	return positive(cost.input) || positive(cost.output) || positive(cost.cacheRead) || positive(cost.cacheWrite);
}

/**
 * A card with no positive base rate and an invalid leg (a negative sentinel
 * such as OpenRouter's `-1` for dynamic routers, or a non-finite value) quotes
 * no price: it becomes the unknown placeholder instead of reading as free.
 * Priced cards and explicit zero cards are returned unchanged.
 */
export function normalizeUnpricedCost(cost: ModelCost): ModelCost {
	if (
		hasTokenPrice(cost) ||
		(Rate.allows(cost.input) &&
			Rate.allows(cost.output) &&
			Rate.allows(cost.cacheRead) &&
			Rate.allows(cost.cacheWrite))
	) {
		return cost;
	}
	return { ...cost, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, unknown: true };
}

/** Validate a canonical long-context tier list before admitting discovery rows. */
export function isLongContextTiers(value: unknown): value is readonly LongContextTokenCost[] {
	return LongContextTiersShape.allows(value);
}

/**
 * Canonical long-context tier order (strictly ascending threshold), returned
 * as a new array; the input is never mutated. Of several tiers at one
 * threshold the first published is kept.
 */
export function sortLongContextTiers(tiers: readonly LongContextTokenCost[]): LongContextTokenCost[] {
	const sorted = tiers
		.map((tier, index) => ({ tier, index }))
		.sort((a, b) => a.tier.inputThreshold - b.tier.inputThreshold || a.index - b.index);
	return sorted
		.filter(
			({ tier }, position) => position === 0 || sorted[position - 1].tier.inputThreshold !== tier.inputThreshold,
		)
		.map(({ tier }) => tier);
}

/** Validate serialized schedules before admitting cached model rows. */
export function isTimeBasedCost(value: unknown): value is TimeBasedCost {
	return TimeBasedCostShape.allows(value);
}

function payload(value: unknown, keys: readonly string[], field: string): Record<string, unknown> {
	if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key))) {
		throw new Error(`Invalid time-based-cost ${field}`);
	}
	return value;
}

function namedEntries(value: unknown, field: string): unknown[] {
	if (!isRecord(value)) throw new Error(`Invalid time-based-cost ${field}: expected named objects`);
	return Object.values(value);
}

/** Parse a KDL ISO UTC instant (`YYYY-MM-DDTHH:mm:ssZ`, optional milliseconds) to Unix ms. */
function parseUtcInstant(date: unknown, axis: string): number {
	const instant = typeof date === "string" ? utcInstant(date) : undefined;
	if (instant === undefined) throw new Error(`Invalid ${axis} effective-from: expected an ISO UTC timestamp`);
	return instant;
}

/** KDL object children are named records; normalize them once while constructing the model. */
export function materializeTimeBasedCost(value: unknown): TimeBasedCost {
	const source = payload(value, ["offPeakMultiplier", "peakWindows", "timezone", "effectiveRates"], "schedule");
	const peakWindows =
		source.peakWindows === undefined
			? undefined
			: namedEntries(source.peakWindows, "peak-windows").map(entry => {
					const window = payload(entry, ["weekdays", "startMinute", "endMinute"], "peak-window");
					if (typeof window.weekdays !== "string" || !/^[0-6](,[0-6])*$/.test(window.weekdays)) {
						throw new Error("Invalid time-based-cost weekdays: expected comma-separated weekday numbers");
					}
					return { ...window, weekdays: window.weekdays.split(",").map(Number) };
				});
	const effectiveRates =
		source.effectiveRates === undefined
			? undefined
			: namedEntries(source.effectiveRates, "effective-rates").map(entry => {
					const rate = payload(
						entry,
						["effectiveFrom", "input", "output", "cacheRead", "cacheWrite", "longContext"],
						"effective-rate",
					);
					const effectiveFrom = parseUtcInstant(rate.effectiveFrom, "time-based-cost");
					// KDL authors one tier per dated card; the model carries tier lists.
					if (rate.longContext !== undefined) {
						const tier = payload(
							rate.longContext,
							["inputThreshold", "inputThresholdInclusive", "input", "output", "cacheRead", "cacheWrite"],
							"long-context",
						);
						return { ...rate, effectiveFrom, longContext: [tier] };
					}
					return { ...rate, effectiveFrom };
				});
	const schedule = {
		...(source.offPeakMultiplier !== undefined && { offPeakMultiplier: source.offPeakMultiplier }),
		...(peakWindows && { peakWindows }),
		...(source.timezone !== undefined && { timezone: source.timezone }),
		...(effectiveRates && { effectiveRates }),
	};
	if (!isTimeBasedCost(schedule))
		throw new Error("Invalid time-based-cost schedule: invalid windows, rates, zone, or multiplier");
	return schedule;
}

/**
 * The dated card due at `timestamp`: the one with the latest `effectiveFrom`
 * at or before it, in any order, or undefined before the first card.
 */
export function dueDatedCard<T extends { effectiveFrom: number }>(
	cards: readonly T[],
	timestamp: number,
): T | undefined {
	let due: T | undefined;
	for (const candidate of cards) {
		if (candidate.effectiveFrom <= timestamp && (due === undefined || candidate.effectiveFrom > due.effectiveFrom)) {
			due = candidate;
		}
	}
	return due;
}

/**
 * The latest `effectiveRates` card of a materialized schedule due at
 * `timestamp`, or undefined before the first one (or without a schedule).
 */
export function dueEffectiveRate(
	schedule: TimeBasedCost | undefined,
	timestamp: number,
): EffectiveTokenCost | undefined {
	return dueDatedCard(schedule?.effectiveRates ?? [], timestamp);
}

const DATED_CARD_KEYS: readonly string[] = ["effectiveFrom", ...TOKEN_COST_LEGS];

/**
 * A dated `effective-rates` card of a `cost-patch`, `cost-fallback` or
 * `credit-rates` rule: the legs it overwrites from `effectiveFrom` (Unix ms).
 */
export interface DatedCostCard extends Partial<TokenCost> {
	effectiveFrom: number;
}

/**
 * Parse the compiled `effective-rates` block of a `cost-patch`,
 * `cost-fallback` or Factory Droid `credit-rates` payload into dated cards,
 * ascending by date. Throws on a malformed card, so a typo in a rule fails the
 * build instead of silently leaving the old price in force.
 */
export function parseDatedCostCards(
	costAxis: unknown,
	axis: "cost-patch" | "cost-fallback" | "credit-rates",
): DatedCostCard[] {
	const effectiveRates = isRecord(costAxis) ? costAxis.effectiveRates : undefined;
	if (effectiveRates === undefined) return [];
	if (!isRecord(effectiveRates)) throw new Error(`Invalid ${axis} effective-rates: expected named objects`);
	const cards = Object.values(effectiveRates).map(entry => {
		if (!isRecord(entry) || Object.keys(entry).some(key => !DATED_CARD_KEYS.includes(key))) {
			throw new Error(`Invalid ${axis} effective-rate: unknown or malformed fields`);
		}
		const card: DatedCostCard = { effectiveFrom: parseUtcInstant(entry.effectiveFrom, axis) };
		for (const leg of TOKEN_COST_LEGS) {
			const value = entry[leg];
			if (value === undefined) continue;
			if (!Rate.allows(value))
				throw new Error(`Invalid ${axis} effective-rate ${leg}: expected a nonnegative number`);
			card[leg] = value;
		}
		return card;
	});
	cards.sort((a, b) => a.effectiveFrom - b.effectiveFrom);
	for (let index = 1; index < cards.length; index++) {
		if (cards[index]!.effectiveFrom === cards[index - 1]!.effectiveFrom) {
			throw new Error(`Invalid ${axis} effective-rates: duplicate effective-from`);
		}
	}
	return cards;
}

/**
 * Earliest instant a rate card can name (the `Date` range minimum). A leading
 * card from here holds the price in force before the first dated change.
 */
export const EARLIEST_EFFECTIVE_FROM = -8_640_000_000_000_000;

/** A schedule of dated rate cards alone: no peak windows, no off-peak discount. */
export const NO_RECURRING_TARIFF: TimeBasedCost = { offPeakMultiplier: 1, peakWindows: [] };

/**
 * A flat card plus its dated overrides as a request-time `ModelCost`: the
 * card due at `now` in the scalar legs, and every period (a leading card for
 * the base price, then each dated card over the previous one) in a
 * `timeBased` schedule without a recurring tariff. The plain card when no
 * dated card exists.
 */
export function datedCost(base: TokenCost, cards: readonly DatedCostCard[], now = Date.now()): ModelCost {
	if (cards.length === 0) return base;
	const effectiveRates: EffectiveTokenCost[] = [{ effectiveFrom: EARLIEST_EFFECTIVE_FROM, ...base }];
	for (const card of cards) effectiveRates.push({ ...effectiveRates.at(-1)!, ...card });
	const timeBased = { ...NO_RECURRING_TARIFF, effectiveRates };
	const { effectiveFrom: _effectiveFrom, ...due } = dueEffectiveRate(timeBased, now)!;
	return { ...due, timeBased };
}

/**
 * Overwrite `cost` legs with the latest dated card due at `now`. Leaves
 * `cost` unchanged before the first card.
 */
export function applyDueDatedCostCard(cost: ModelCost, cards: readonly DatedCostCard[], now = Date.now()): void {
	const due = dueDatedCard(cards, now);
	if (due === undefined) return;
	for (const leg of TOKEN_COST_LEGS) {
		const value = due[leg];
		if (value !== undefined) cost[leg] = value;
	}
	const stillUnknown = cost.unknownLegs?.filter(leg => due[leg] === undefined);
	if (stillUnknown?.length) cost.unknownLegs = stillUnknown;
	else delete cost.unknownLegs;
}
