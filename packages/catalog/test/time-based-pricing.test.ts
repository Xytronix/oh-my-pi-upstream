import { describe, expect, it, spyOn } from "bun:test";
import { fixtureModel, withTempDir } from "./helpers/ucatalog1";
import * as path from "node:path";
import { applyCatalogCorrections, buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import {
	calculateCost,
	calculateUncachedInputCost,
	calculateUsageCost,
	getBundledModel,
	getEffectiveTokenCost,
	getNextTimeBasedPricingTransition,
	getTimeBasedPricingPeriod,
	hasRecurringTariff,
} from "@oh-my-pi/pi-catalog/models";
import type { ModelCost, ModelSpec, TokenCost, Usage } from "@oh-my-pi/pi-catalog/types";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { isTimeBasedCost, materializeTimeBasedCost } from "../src/pricing";

const card = (input: number, output: number, cacheRead: number, cacheWrite = 0): TokenCost => ({
	input,
	output,
	cacheRead,
	cacheWrite,
});

function spec(id = "deepseek-v4-flash", provider = "deepseek"): ModelSpec<"openai-completions"> {
	return fixtureModel(id, "openai-completions", provider, {
		baseUrl: "https://api.deepseek.com",
		contextWindow: 1_000_000,
		maxTokens: 384_000,
		cost: card(9, 8, 7, 6),
	});
}

function usage(input = 1_000_000, output = 1_000_000, cacheRead = 1_000_000, cacheWrite = 1_000_000): Usage {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

const monday = Date.parse("2026-09-07T00:00:00Z");
const peak = Date.parse("2026-09-10T02:00:00Z");
const offPeak = Date.parse("2026-09-10T05:00:00Z");

describe("time-based token pricing", () => {
	it("ends TypeSafe Jev 1.16 introductory pricing at midnight UTC without charging for output", () => {
		const bundled = getBundledModel("typesafe", "jev-1.16.0");
		// TypeSafe discovery reports zero rates when it lists a model without pricing.
		const discovered = buildModel({ ...bundled, cost: card(0, 0, 0) });
		const cutoff = Date.parse("2027-01-01T00:00:00Z");
		for (const model of [bundled, discovered]) {
			expect(calculateCost(model, usage(), cutoff - 1).total).toBeCloseTo(0.021, 12);
			expect(calculateCost(model, usage(), cutoff).total).toBeCloseTo(0.042, 12);
		}
	});

	it("uses half-open intervals at every UTC window edge", () => {
		const model = buildModel(spec());
		for (const [minute, before, at] of [
			[60, 0.15, 0.3],
			[240, 0.3, 0.15],
			[360, 0.15, 0.3],
			[600, 0.3, 0.15],
		] as const) {
			const timestamp = monday + minute * 60_000;
			expect(calculateUncachedInputCost(model.cost, 1_000_000, timestamp - 1)).toBeCloseTo(before, 12);
			expect(calculateUncachedInputCost(model.cost, 1_000_000, timestamp)).toBeCloseTo(at, 12);
		}
	});

	it("charges peak on every weekday and off-peak all weekend, independent of local date", () => {
		const model = buildModel(spec());
		for (let day = 0; day < 7; day++) {
			for (const minute of [120, 420]) {
				expect(
					calculateUncachedInputCost(model.cost, 1_000_000, monday + day * 86_400_000 + minute * 60_000),
				).toBeCloseTo(day < 5 ? 0.3 : 0.15, 12);
			}
		}
		// Both describe Monday 01:00 UTC, despite different local weekdays/hours.
		for (const instant of ["2026-09-06T18:00:00-07:00", "2026-09-07T10:00:00+09:00"]) {
			expect(calculateUncachedInputCost(model.cost, 1_000_000, Date.parse(instant))).toBeCloseTo(0.3, 12);
		}
	});

	it("prices mixed uncached, cached, and output tokens at each request's frozen timestamp", () => {
		const model = buildModel(spec());
		const first = usage();
		const second = usage();
		calculateCost(model, first, peak);
		calculateCost(model, second, offPeak);
		const rates = { ...card(0.3, 1.2, 0.006), total: 1.506 };
		for (const field of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
			expect(first.cost[field]).toBeCloseTo(rates[field], 12);
			expect(second.cost[field]).toBeCloseTo(rates[field] * 0.5, 12);
		}
		expect(first.cost.total + second.cost.total).toBeCloseTo(2.259, 12);
	});

	it("keeps Pro billing distinct from Flash after the canceled September transition", () => {
		const cutoff = Date.parse("2026-09-14T04:00:00Z");
		const nextPeak = Date.parse("2026-09-14T06:00:00Z");
		const proCard = { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 };
		const flashCard = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
		for (const pro of [buildModel(spec("deepseek-v4-pro")), getBundledModel("deepseek", "deepseek-v4-pro")]) {
			expect(getEffectiveTokenCost(pro.cost, cutoff)).toMatchObject(proCard);
			expect(getEffectiveTokenCost(pro.cost, nextPeak)).toMatchObject(proCard);
			expect(calculateCost(pro, usage(), cutoff - 1).total).toBeCloseTo(5.324, 12);
			expect(calculateCost(pro, usage(), cutoff).total).toBeCloseTo(2.662, 12);
			expect(calculateCost(pro, usage(), nextPeak).total).toBeCloseTo(5.324, 12);
		}
		expect(getEffectiveTokenCost(buildModel(spec("deepseek-flash")).cost, nextPeak)).toMatchObject(flashCard);
	});

	it("applies first-party policies to documented aliases but not reseller or expiring products", () => {
		for (const id of ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-flash-vision-exp"]) {
			expect(calculateCost(buildModel(spec(id)), usage(), offPeak).total).toBeCloseTo(0.753, 12);
		}
		for (const candidate of [
			spec("deepseek-v4-flash", "openrouter"),
			spec("deepseek/deepseek-v4-pro", "together"),
			spec("deepseek-v4.1-flash-expires-on-0910"),
		]) {
			const model = buildModel(candidate);
			expect(calculateCost(model, usage(), offPeak).total).toBeCloseTo(30, 12);
		}
		// Bundled rows must carry the same materialized pricing as discovery-built rows.
		expect(calculateCost(getBundledModel("deepseek", "deepseek-v4-flash"), usage(), offPeak).total).toBeCloseTo(
			0.753,
			12,
		);
	});

	it("selects effective rates before context tiers and discounts all billable token dimensions", () => {
		const cost: ModelCost = {
			...card(1, 2, 0.1, 1.25),
			longContext: [{ ...card(2, 4, 0.2, 2.5), inputThreshold: 100 }],
			timeBased: {
				offPeakMultiplier: 0.5,
				// Monday-only peak: every timestamp below (Thursday 1970-01-01) is off-peak.
				peakWindows: [{ weekdays: [1], startMinute: 0, endMinute: 1440 }],
				effectiveRates: [
					{ ...card(5, 6, 0.5, 6.25), effectiveFrom: 2000 },
					{
						...card(3, 4, 0.3, 3.75),
						effectiveFrom: 1000,
						longContext: [{ ...card(4, 8, 0.4, 5), inputThreshold: 100, inputThresholdInclusive: true }],
					},
				],
			},
		};
		const atThreshold = usage(40, 10, 20, 20);
		atThreshold.orchestration = { input: 10, output: 5, cacheRead: 10 };
		atThreshold.cttl = { ephemeral5m: 10, ephemeral1h: 5 };
		const charged = calculateUsageCost(cost, atThreshold, 1000);
		expect(charged.input).toBeCloseTo(((50 * 4) / 1e6) * 0.5, 12);
		expect(charged.output).toBeCloseTo(((15 * 8) / 1e6) * 0.5, 12);
		expect(charged.cacheRead).toBeCloseTo(((30 * 0.4) / 1e6) * 0.5, 12);
		expect(charged.cacheWrite).toBeCloseTo(((15 * 5 + 5 * 8) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 100, 999)).toBeCloseTo(((100 * 1) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 101, 999)).toBeCloseTo(((101 * 2) / 1e6) * 0.5, 12);
		expect(calculateUncachedInputCost(cost, 99, 1000)).toBeCloseTo(((99 * 3) / 1e6) * 0.5, 12);
		// A later full replacement without a tier must not inherit the base/previous tier.
		expect(calculateUncachedInputCost(cost, 101, 2000)).toBeCloseTo(((101 * 5) / 1e6) * 0.5, 12);
	});

	it("prices the whole request at the highest long-context tier the prompt reaches", () => {
		const cost: ModelCost = {
			input: 1,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			// Deliberately unsorted: selection is by threshold, not array order.
			longContext: [
				{ inputThreshold: 272_000, input: 4, output: 8, cacheRead: 0, cacheWrite: 0 },
				{ inputThreshold: 128_000, input: 2, output: 4, cacheRead: 0, cacheWrite: 0 },
				{ inputThreshold: 200_000, input: 3, output: 6, cacheRead: 0, cacheWrite: 0 },
			],
		};
		expect(calculateUncachedInputCost(cost, 128_000)).toBeCloseTo((128_000 * 1) / 1e6, 12);
		expect(calculateUncachedInputCost(cost, 128_001)).toBeCloseTo((128_001 * 2) / 1e6, 12);
		expect(calculateUncachedInputCost(cost, 200_001)).toBeCloseTo((200_001 * 3) / 1e6, 12);
		expect(calculateUncachedInputCost(cost, 272_001)).toBeCloseTo((272_001 * 4) / 1e6, 12);
	});

	it("prices a leg the selected tier never quoted at zero, whatever number it carries", () => {
		const cost: ModelCost = {
			input: 1,
			output: 2,
			cacheRead: 0.1,
			cacheWrite: 0,
			longContext: [
				{ inputThreshold: 100, input: 2, output: 4, cacheRead: 0.7, cacheWrite: 0, unknownLegs: ["cacheRead"] },
			],
		};
		const charged = calculateUsageCost(cost, usage(101, 0, 1_000_000, 0));
		expect(charged.input).toBeCloseTo((101 * 2) / 1e6, 12);
		// Neither the tier's stale 0.7 nor the base card's 0.1.
		expect(charged.cacheRead).toBe(0);
	});

	it("defaults scheduled pricing to now but never consults the clock for flat cards", () => {
		const clock = spyOn(Date, "now").mockReturnValue(offPeak);
		try {
			const flat = spec().cost;
			expect(calculateUsageCost(flat, usage()).total).toBeCloseTo(30, 12);
			expect(calculateUncachedInputCost(flat, 1_000_000)).toBeCloseTo(9, 12);
			expect(clock).not.toHaveBeenCalled();
			const scheduled = buildModel(spec()).cost;
			expect(calculateUsageCost(scheduled, usage()).total).toBeCloseTo(0.753, 12);
		} finally {
			clock.mockRestore();
		}
	});
});

const minute = 60_000;
const day = 86_400_000;
const week = 7 * day;
const weekdays = [1, 2, 3, 4, 5];

function scheduled(windows: [number[], number, number][], offPeakMultiplier = 0.5): ModelCost {
	return {
		...spec().cost,
		timeBased: {
			offPeakMultiplier,
			peakWindows: windows.map(([weekdays, startMinute, endMinute]) => ({ weekdays, startMinute, endMinute })),
		},
	};
}

describe("recurring tariff period and transitions", () => {
	it("uses half-open recurring boundaries even when both periods charge the same rate", () => {
		const cost = scheduled([[[1], 60, 120]], 1);
		const start = monday + 60 * minute;
		const end = monday + 120 * minute;
		for (const [at, period, next] of [
			[start - 1, "off-peak", start],
			[start, "peak", end],
			[end - 1, "peak", end],
			[end, "off-peak", start + week],
		] as const) {
			expect(getTimeBasedPricingPeriod(cost, at)).toBe(period);
			expect(getNextTimeBasedPricingTransition(cost, at)).toBe(next);
		}
	});

	it("does not wake at an overlapping or touching edge when the period cannot change", () => {
		const cost = scheduled([
			[[1], 180, 240],
			[[1], 60, 120],
			[[1], 90, 180],
		]);
		const start = monday + 60 * minute;
		const end = monday + 240 * minute;
		expect(getNextTimeBasedPricingTransition(cost, monday)).toBe(start);
		for (const at of [start, monday + 120 * minute, monday + 180 * minute]) {
			expect(getNextTimeBasedPricingTransition(cost, at)).toBe(end);
		}
	});

	it("crosses the weekend and merges midnight windows across UTC week rollover", () => {
		const business = scheduled([
			[weekdays, 60, 240],
			[weekdays, 360, 600],
		]);
		const fridayEnd = monday + 4 * day + 600 * minute;
		const sunday = monday + 6 * day;
		expect(getTimeBasedPricingPeriod(business, fridayEnd)).toBe("off-peak");
		for (const at of [fridayEnd, sunday])
			expect(getNextTimeBasedPricingTransition(business, at)).toBe(monday + week + 60 * minute);
		const midnight = scheduled([
			[[6], 1380, 1440],
			[[0], 0, 60],
		]);
		expect(getTimeBasedPricingPeriod(midnight, sunday)).toBe("peak");
		for (const at of [sunday - minute, sunday])
			expect(getNextTimeBasedPricingTransition(midnight, at)).toBe(sunday + 60 * minute);
	});

	it("does not set a timer if the period never changes", () => {
		const allWeek = scheduled([[[0, 1, 2, 3, 4, 5, 6], 0, 1440]]);
		const noWindows = scheduled([]);
		expect(getTimeBasedPricingPeriod(allWeek, monday)).toBe("peak");
		// Without a peak window there is no tariff to apply: the gateway bills
		// full price, so no discount and no period.
		expect(getTimeBasedPricingPeriod(noWindows, monday)).toBeUndefined();
		expect(calculateUncachedInputCost(noWindows, 1_000_000, monday)).toBeCloseTo(9, 12);
		for (const cost of [allWeek, noWindows])
			expect(getNextTimeBasedPricingTransition(cost, monday + 1)).toBeUndefined();
	});

	it("consults the clock only for scheduled cards with no supplied timestamp", () => {
		const clock = spyOn(Date, "now").mockReturnValue(peak);
		try {
			const flat = spec().cost;
			const cost = scheduled([
				[weekdays, 60, 240],
				[weekdays, 360, 600],
			]);
			expect(getTimeBasedPricingPeriod(flat)).toBeUndefined();
			expect(getNextTimeBasedPricingTransition(flat)).toBeUndefined();
			expect(getTimeBasedPricingPeriod(cost, offPeak)).toBe("off-peak");
			expect(getNextTimeBasedPricingTransition(cost, offPeak)).toBe(Date.parse("2026-09-10T06:00:00Z"));
			expect(clock).not.toHaveBeenCalled();
			expect(getTimeBasedPricingPeriod(cost)).toBe("peak");
			expect(getNextTimeBasedPricingTransition(cost)).toBe(Date.parse("2026-09-10T04:00:00Z"));
		} finally {
			clock.mockRestore();
		}
	});

	describe("in the schedule's time zone", () => {
		// 09:00–17:00 New York wall clock on weekdays, half open.
		const newYork: ModelCost = {
			...spec().cost,
			timeBased: {
				offPeakMultiplier: 0.5,
				timezone: "America/New_York",
				peakWindows: [{ weekdays: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1020 }],
			},
		};

		it("follows the zone's daylight-saving offset rather than a fixed one", () => {
			// Summer (EDT, UTC-4): 09:00 local = 13:00Z.
			const julyStart = Date.parse("2026-07-15T13:00:00Z");
			expect(getTimeBasedPricingPeriod(newYork, julyStart - 1)).toBe("off-peak");
			expect(getTimeBasedPricingPeriod(newYork, julyStart)).toBe("peak");
			expect(getTimeBasedPricingPeriod(newYork, Date.parse("2026-07-15T21:00:00Z"))).toBe("off-peak");
			// Winter (EST, UTC-5): 09:00 local = 14:00Z; 13:30Z is still 08:30 local.
			expect(getTimeBasedPricingPeriod(newYork, Date.parse("2027-01-13T13:30:00Z"))).toBe("off-peak");
			expect(getTimeBasedPricingPeriod(newYork, Date.parse("2027-01-13T14:00:00Z"))).toBe("peak");
			expect(calculateUncachedInputCost(newYork, 1_000_000, Date.parse("2027-01-13T13:30:00Z"))).toBeCloseTo(
				4.5,
				12,
			);
		});

		it("uses the local weekday across the UTC date line", () => {
			// Friday-evening window, 20:00–24:00 New York time.
			const evening: ModelCost = {
				...newYork,
				timeBased: { ...newYork.timeBased!, peakWindows: [{ weekdays: [5], startMinute: 1200, endMinute: 1440 }] },
			};
			// Saturday 02:00Z is Friday 22:00 EDT: peak locally although UTC says Saturday.
			expect(getTimeBasedPricingPeriod(evening, Date.parse("2026-09-12T02:00:00Z"))).toBe("peak");
			// Friday 22:00Z is Friday 18:00 EDT: before the window although UTC says 22:00 Friday.
			expect(getTimeBasedPricingPeriod(evening, Date.parse("2026-09-11T22:00:00Z"))).toBe("off-peak");
		});

		it("schedules transitions across a daylight-saving change", () => {
			// DST ends Sunday 2026-11-01: Friday's peak ends 17:00 EDT (21:00Z);
			// Monday's begins 09:00 EST (14:00Z), one hour later in UTC than before.
			expect(getNextTimeBasedPricingTransition(newYork, Date.parse("2026-10-30T20:00:00Z"))).toBe(
				Date.parse("2026-10-30T21:00:00Z"),
			);
			expect(getNextTimeBasedPricingTransition(newYork, Date.parse("2026-10-30T21:00:00Z"))).toBe(
				Date.parse("2026-11-02T14:00:00Z"),
			);
		});

		it("enters a window whose start daylight saving skips at the jump itself", () => {
			// 02:30 local does not exist on 2026-03-08: clocks jump 02:00 EST → 03:00 EDT
			// at 07:00Z, landing inside a Sunday 02:30–03:15 window.
			const skipped: ModelCost = {
				...spec().cost,
				timeBased: {
					offPeakMultiplier: 0.5,
					timezone: "America/New_York",
					peakWindows: [{ weekdays: [0], startMinute: 150, endMinute: 195 }],
				},
			};
			expect(getNextTimeBasedPricingTransition(skipped, Date.parse("2026-03-08T05:00:00Z"))).toBe(
				Date.parse("2026-03-08T07:00:00Z"),
			);
			expect(getTimeBasedPricingPeriod(skipped, Date.parse("2026-03-08T07:00:00Z"))).toBe("peak");
			expect(getNextTimeBasedPricingTransition(skipped, Date.parse("2026-03-08T07:00:00Z"))).toBe(
				Date.parse("2026-03-08T07:15:00Z"),
			);
		});

		it("re-enters a window during the hour daylight saving repeats", () => {
			// 2026-11-01 01:00–02:00 local happens twice (EDT, then EST from 06:00Z).
			const repeated: ModelCost = {
				...spec().cost,
				timeBased: {
					offPeakMultiplier: 0.5,
					timezone: "America/New_York",
					peakWindows: [{ weekdays: [0], startMinute: 90, endMinute: 105 }],
				},
			};
			// 05:50Z is 01:50 EDT, after the first 01:30–01:45; the second begins at 06:30Z.
			expect(getNextTimeBasedPricingTransition(repeated, Date.parse("2026-11-01T05:50:00Z"))).toBe(
				Date.parse("2026-11-01T06:30:00Z"),
			);
			expect(getTimeBasedPricingPeriod(repeated, Date.parse("2026-11-01T06:40:00Z"))).toBe("peak");
		});

		it("finds the next change when a two-hour offset shift stretches the week", () => {
			// Antarctica/Troll falls back UTC+2 → UTC+0 on 2026-10-25 01:00Z. A weekly
			// Saturday 23:00–23:01 local window ends at 21:01Z on 10-24 (+2) and next
			// starts at 23:00Z on 10-31 (+0): seven days, one hour and 59 minutes later.
			const troll: ModelCost = {
				...spec().cost,
				timeBased: {
					offPeakMultiplier: 0.5,
					timezone: "Antarctica/Troll",
					peakWindows: [{ weekdays: [6], startMinute: 1380, endMinute: 1381 }],
				},
			};
			expect(getTimeBasedPricingPeriod(troll, Date.parse("2026-10-24T21:00:00Z"))).toBe("peak");
			expect(getNextTimeBasedPricingTransition(troll, Date.parse("2026-10-24T21:01:00Z"))).toBe(
				Date.parse("2026-10-31T23:00:00Z"),
			);
		});

		it("bills an unknown zone at peak and never schedules a change", () => {
			const unknown: ModelCost = {
				...newYork,
				timeBased: { ...newYork.timeBased!, timezone: "Mars/Olympus_Mons" },
			};
			const saturday = Date.parse("2026-09-12T12:00:00Z");
			expect(getTimeBasedPricingPeriod(unknown, saturday)).toBe("peak");
			expect(calculateUncachedInputCost(unknown, 1_000_000, saturday)).toBeCloseTo(9, 12);
			expect(getNextTimeBasedPricingTransition(unknown, saturday)).toBeUndefined();
		});
	});
});

function schedulePayload() {
	return {
		offPeakMultiplier: 0.5,
		peakWindows: { morning: { weekdays: "1,2,3,4,5", startMinute: 60, endMinute: 240 } },
		effectiveRates: {
			next: { effectiveFrom: "2026-09-14T04:00:00Z", input: 3, output: 4, cacheRead: 0.1, cacheWrite: 0 },
		},
	};
}

describe("financial schedule validation", () => {
	it("normalizes named KDL objects into an executable schedule", () => {
		const model = spec("custom-model", "custom");
		applyCatalogCorrections(model, { timeBased: schedulePayload() });
		expect(calculateUncachedInputCost(model.cost, 1_000_000, Date.parse("2026-09-14T04:00:00Z"))).toBeCloseTo(
			1.5,
			12,
		);
	});

	it("rejects malformed financial payloads instead of silently changing billing", () => {
		const valid = schedulePayload();
		const { morning } = valid.peakWindows;
		const { next } = valid.effectiveRates;
		const invalid = [
			{ ...valid, offPeakMultiplier: -0.5 },
			{ ...valid, offPeakMultiplier: Number.NaN },
			{ ...valid, peakWindows: [] },
			{ ...valid, peakWindow: valid.peakWindows },
			{ ...valid, effectiveRates: { first: next, second: next } },
			...[{ weekdays: "1,7" }, { weekdays: "1,1" }, { startMinute: 240 }, { endMinute: 1441 }].map(outside => ({
				...valid,
				peakWindows: { morning: { ...morning, ...outside } },
			})),
			...[
				{ effectiveFrom: "2026-02-30T04:00:00Z" },
				{ input: Infinity },
				{ longContext: { inputThreshold: 10 } },
			].map(outside => ({
				...valid,
				effectiveRates: { next: { ...next, ...outside } },
			})),
		];
		for (const payload of invalid) expect(() => materializeTimeBasedCost(payload)).toThrow("Invalid time-based-cost");
		const serialized = materializeTimeBasedCost(valid);
		expect(
			isTimeBasedCost({
				...serialized,
				effectiveRates: [{ ...serialized.effectiveRates?.[0], effectiveFrom: Infinity }],
			}),
		).toBe(false);
	});

	it("rejects malformed cost-patch and cost-fallback dated cards instead of keeping the old price", () => {
		const card = { effectiveFrom: "2026-12-01T08:00:00Z", input: 4, output: 20 };
		const invalid = [
			{ ...card, effectiveFrom: "2026-12-01" },
			{ ...card, effectiveFrom: "2026-02-30T08:00:00Z" },
			{ ...card, input: -1 },
			{ ...card, cache_read: 0.2 },
		];
		for (const axis of ["costPatch", "costFallback"] as const) {
			const name = axis === "costPatch" ? "cost-patch" : "cost-fallback";
			for (const effectiveRate of invalid) {
				const catalog = { [axis]: { input: 2, output: 10, effectiveRates: { listPrice: effectiveRate } } };
				expect(() => applyCatalogCorrections(spec("custom-model", "custom"), catalog)).toThrow(`Invalid ${name}`);
			}
			const duplicate = { [axis]: { input: 2, output: 10, effectiveRates: { first: card, second: card } } };
			expect(() => applyCatalogCorrections(spec("custom-model", "custom"), duplicate)).toThrow(`Invalid ${name}`);
		}
	});
});

describe("dated catalog corrections", () => {
	it("retains per-leg uncertainty and derived long-context rates across dated-card rebuilds", () => {
		const cutoff = Date.parse("2026-12-01T08:00:00Z");
		const clock = spyOn(Date, "now").mockReturnValue(cutoff - 1);
		const model = spec("custom-dated", "custom");
		model.cost = { input: 1, output: 9, cacheRead: 0.1, cacheWrite: 0, unknownLegs: ["output"] };
		const catalog = {
			costPatch: {
				input: 2,
				cacheRead: 0.2,
				effectiveRates: { next: { effectiveFrom: "2026-12-01T08:00:00Z", input: 4, output: 20 } },
			},
			longContext: { inputThreshold: 100, multiplier: 2, outputMultiplier: 1 },
			cacheWriteRate: 1.25,
		};
		try {
			applyCatalogCorrections(model, catalog);
			const schedule = model.cost.timeBased;
			if (!schedule) throw new Error("Expected dated catalog schedule");
			expect(hasRecurringTariff(schedule)).toBe(false);
			expect(getTimeBasedPricingPeriod(model.cost, cutoff)).toBeUndefined();
			expect(getNextTimeBasedPricingTransition(model.cost, cutoff)).toBeUndefined();
			expect(getEffectiveTokenCost(model.cost, cutoff - 1)).toMatchObject({
				input: 2,
				output: 9,
				cacheRead: 0.2,
				cacheWrite: 2.5,
				unknownLegs: ["output"],
			});
			expect(getEffectiveTokenCost(model.cost, cutoff)).toMatchObject({
				input: 4,
				output: 20,
				cacheRead: 0.2,
				cacheWrite: 5,
			});
			for (const [timestamp, input, output, cacheWrite] of [
				[cutoff - 1, 4, 0, 5],
				[cutoff, 8, 20, 10],
			] as const) {
				const charged = calculateUsageCost(model.cost, usage(150, 1_000_000, 1_000_000, 1_000_000), timestamp);
				expect(charged.input).toBeCloseTo((150 * input) / 1e6, 12);
				expect(charged.output).toBe(output);
				expect(charged.cacheRead).toBe(0.4);
				expect(charged.cacheWrite).toBe(cacheWrite);
			}
			const scheduleBeforeRebuild = model.cost.timeBased;
			clock.mockReturnValue(cutoff);
			applyCatalogCorrections(model, catalog);
			expect(model.cost.unknownLegs).toBeUndefined();
			expect(model.cost.timeBased).toEqual(scheduleBeforeRebuild);
			expect(getEffectiveTokenCost(model.cost)).toMatchObject({ input: 4, output: 20 });
			expect(getEffectiveTokenCost(model.cost, cutoff - 1)).toMatchObject({
				input: 2,
				output: 9,
				unknownLegs: ["output"],
			});
		} finally {
			clock.mockRestore();
		}
	});

	it("uses fallback schedules for unpriced sentinels without overwriting real discovery prices", () => {
		const cutoff = Date.parse("2026-12-01T08:00:00Z");
		const clock = spyOn(Date, "now").mockReturnValue(cutoff - 1);
		const catalog = {
			costFallback: {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 0,
				effectiveRates: {
					next: { effectiveFrom: "2026-12-01T08:00:00Z", input: 4, output: 20, cacheRead: 0.2 },
				},
			},
		};
		try {
			const unpriced = spec("custom-dated", "custom");
			unpriced.cost = { input: -1, output: -1, cacheRead: -1, cacheWrite: 0, unknown: true };
			applyCatalogCorrections(unpriced, catalog);
			expect(unpriced.cost.unknown).toBeUndefined();
			expect(getEffectiveTokenCost(unpriced.cost, cutoff - 1)).toMatchObject({ input: 2, output: 10 });
			expect(getEffectiveTokenCost(unpriced.cost, cutoff)).toMatchObject({ input: 4, output: 20 });
			const priced = spec("custom-dated", "custom");
			applyCatalogCorrections(priced, catalog);
			expect(priced.cost).toEqual({ input: 9, output: 8, cacheRead: 7, cacheWrite: 6 });
		} finally {
			clock.mockRestore();
		}
	});
});

describe("pricing discovery and cache", () => {
	it("retains custom static schedules when merging discovery ratecards and restoring cache", async () => {
		await withTempDir(async tempDir => {
			const base = spec("scheduled-model", "custom-scheduled");
			// Monday-only peak, so the Thursday `offPeak` timestamp is discounted.
			base.cost.timeBased = {
				offPeakMultiplier: 0.5,
				peakWindows: [{ weekdays: [1], startMinute: 0, endMinute: 1440 }],
			};
			const dynamic = { ...base, cost: { input: 4, output: 3, cacheRead: 2, cacheWrite: 1 } };
			const options = {
				providerId: base.provider,
				staticModels: [base],
				cacheDbPath: path.join(tempDir, "models.db"),
			};
			const online = await resolveProviderModels<"openai-completions">(
				{ ...options, fetchDynamicModels: async () => [dynamic] },
				"online",
			);
			expect(calculateCost(online.models[0]!, usage(), offPeak).total).toBeCloseTo(5, 12);
			const offline = await resolveProviderModels<"openai-completions">(options, "offline");
			expect(calculateCost(offline.models[0]!, usage(), offPeak).total).toBeCloseTo(5, 12);
		});
	});

	it("retains dated cards and canonical tier lists through discovery rebuilds and offline restore", async () => {
		const cutoff = Date.parse("2026-12-01T08:00:00Z");
		const clock = spyOn(Date, "now").mockReturnValue(cutoff - 1);
		const base = spec("dated-model", "custom-dated");
		applyCatalogCorrections(base, {
			costPatch: {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 0,
				effectiveRates: {
					next: { effectiveFrom: "2026-12-01T08:00:00Z", input: 4, output: 20, cacheRead: 0.2 },
				},
			},
			longContext: { inputThreshold: 100, multiplier: 2, outputMultiplier: 1 },
		});
		try {
			await withTempDir(async tempDir => {
				const options = {
					providerId: base.provider,
					staticModels: [base],
					cacheDbPath: path.join(tempDir, "models.db"),
				};
				for (const mode of ["online", "offline"] as const) {
					if (mode === "offline") clock.mockReturnValue(cutoff);
					const resolved = await resolveProviderModels<"openai-completions">(
						mode === "online" ? { ...options, fetchDynamicModels: async () => [base] } : options,
						mode,
					);
					const model = resolved.models[0];
					if (!model) throw new Error("Expected dated model after provider resolution");
					expect(getEffectiveTokenCost(model.cost, cutoff - 1)).toMatchObject({ input: 2, output: 10 });
					expect(getEffectiveTokenCost(model.cost, cutoff)).toMatchObject({ input: 4, output: 20 });
					expect(calculateUncachedInputCost(model.cost, 150, cutoff - 1)).toBeCloseTo((150 * 4) / 1e6, 12);
					expect(calculateUncachedInputCost(model.cost, 150, cutoff)).toBeCloseTo((150 * 8) / 1e6, 12);
					expect(Array.isArray(model.cost.longContext)).toBe(true);
				}
			});
		} finally {
			clock.mockRestore();
		}
	});
});

describe("DeepSeek provider metadata corrections", () => {
	const id = "deepseek-flash";
	const efforts = [Effort.Low, Effort.High, Effort.Max];

	it("keeps the bare alias's V4.1 limits, effort ladder, and tool replay through provider resolution", async () => {
		const bundled = getBundledModel<"openai-completions">("deepseek", id);
		const { models } = await resolveProviderModels<"openai-completions">(
			{
				providerId: "deepseek",
				staticModels: [bundled as ModelSpec<"openai-completions">],
				cacheDbPath: ":memory:",
			},
			"offline",
		);
		const model = models.find(model => model.id === id);
		expect(model).toMatchObject({
			contextWindow: 1_000_000,
			maxTokens: 384_000,
			reasoning: true,
			thinking: { mode: "effort", efforts },
			compat: {
				supportsToolChoice: false,
				maxTokensField: "max_tokens",
				reasoningContentField: "reasoning_content",
				requiresReasoningContentForToolCalls: true,
				requiresAssistantContentForToolCalls: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			},
		});
	});

	it("upgrades stale non-reasoning alias specs to V4.1", () => {
		const model = buildModel({ ...spec(id), reasoning: false });
		expect(model).toMatchObject({ reasoning: true, thinking: { efforts } });
	});
});
