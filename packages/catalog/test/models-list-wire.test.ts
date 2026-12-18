import { describe, expect, it } from "bun:test";
import type { ModelCost } from "@oh-my-pi/pi-catalog/types";
import { modelCostToWirePricing, shiftDecimal, wirePricingToModelCost } from "@oh-my-pi/pi-catalog/wire/models-list";

const NOW = Date.parse("2026-09-30T00:00:00.000Z");

describe("models-list wire pricing", () => {
	it("keeps a quoted zero leg known and an absent leg unknown in both directions", () => {
		const imported = wirePricingToModelCost({ prompt: "0.000003", completion: "0" });
		expect(imported).toEqual({
			input: 3,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			unknownLegs: ["cacheRead", "cacheWrite"],
		});
		expect(modelCostToWirePricing(imported, NOW)).toEqual({ prompt: "0.000003", completion: "0" });
		// A cache-only card is partially known, not dropped.
		expect(wirePricingToModelCost({ input_cache_read: "0.0000003" })).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0.3,
			cacheWrite: 0,
			unknownLegs: ["input", "output", "cacheWrite"],
		});
	});

	it("reads negative sentinels as unknown rather than free", () => {
		expect(wirePricingToModelCost({ prompt: "-1", completion: "-1" })).toBeUndefined();
		expect(wirePricingToModelCost({ prompt: "-1", completion: "-1", image: "0.04" })).toEqual({
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			unknown: true,
			perImage: 0.04,
		});
	});

	it("converts decimals exactly within the representable range and rejects the rest without allocating", () => {
		const imported = wirePricingToModelCost({
			prompt: "4.0000000000000003e-7",
			completion: "0.0000012",
			input_cache_read: "5e-320",
			input_cache_write: "1e-400",
			request: "0.005",
		});
		expect(imported).toMatchObject({ input: 0.4, output: 1.2, cacheRead: 5e-314, perRequest: 0.005 });
		// Underflow to zero would be a fake free rate: the leg is unknown instead.
		expect(imported?.unknownLegs).toEqual(["cacheWrite"]);
		expect(shiftDecimal("1e-999999999", 6)).toBeUndefined();
		expect(shiftDecimal("0e999999999", 6)).toBe("0");
		expect(shiftDecimal(Number.MIN_VALUE, 6)).toBe(`0.${"0".repeat(317)}5`);
	});

	it("keeps every published tier in ascending order with its own unknown legs", () => {
		const imported = wirePricingToModelCost({
			prompt: "0.000003",
			completion: "0.000015",
			input_cache_read: "0.0000003",
			input_cache_write: "0.00000375",
			long_context: [
				{ input_threshold: 272_000, prompt: "0.000009", completion: "0.00004" },
				{ input_threshold: 200_000, prompt: "0.000006", completion: "0.00003", input_cache_read: "0.0000006" },
			],
		});
		expect(imported?.longContext).toEqual([
			{ inputThreshold: 200_000, input: 6, output: 30, cacheRead: 0.6, cacheWrite: 0, unknownLegs: ["cacheWrite"] },
			{
				inputThreshold: 272_000,
				input: 9,
				output: 40,
				cacheRead: 0,
				cacheWrite: 0,
				unknownLegs: ["cacheRead", "cacheWrite"],
			},
		]);
		expect(modelCostToWirePricing(imported, NOW)?.long_context).toEqual([
			{ input_threshold: 200_000, prompt: "0.000006", completion: "0.00003", input_cache_read: "0.0000006" },
			{ input_threshold: 272_000, prompt: "0.000009", completion: "0.00004" },
		]);
	});

	it("round-trips a zoned schedule with dated cards", () => {
		const cost: ModelCost = {
			input: 0.28,
			output: 0.42,
			cacheRead: 0.028,
			cacheWrite: 0,
			longContext: [
				{
					input: 0.56,
					output: 0.84,
					cacheRead: 0.056,
					cacheWrite: 0,
					inputThreshold: 200_000,
					inputThresholdInclusive: true,
				},
			],
			timeBased: {
				offPeakMultiplier: 0.5,
				peakWindows: [{ weekdays: [1, 2, 3, 4, 5], startMinute: 30, endMinute: 990 }],
				timezone: "Asia/Shanghai",
				effectiveRates: [
					{
						effectiveFrom: NOW + 86_400_000,
						input: 0.3,
						output: 1.2,
						cacheRead: 0.03,
						cacheWrite: 0,
						unknownLegs: ["cacheWrite"],
					},
				],
			},
		};
		const wire = modelCostToWirePricing(cost, NOW);
		expect(wire?.time_based?.timezone).toBe("Asia/Shanghai");
		expect(wire?.time_based?.effective_rates?.[0]).toEqual({
			effective_from: "2026-10-01T00:00:00.000Z",
			prompt: "0.0000003",
			completion: "0.0000012",
			input_cache_read: "0.00000003",
		});
		expect(wirePricingToModelCost(JSON.parse(JSON.stringify(wire)))).toEqual(cost);
	});

	it("keeps dated cards but drops the off-peak schedule under an unresolvable zone", () => {
		const imported = wirePricingToModelCost({
			prompt: "0.000001",
			completion: "0.000002",
			input_cache_read: "0",
			input_cache_write: "0",
			time_based: {
				off_peak_multiplier: 0.5,
				peak_windows: [{ weekdays: [1], start_minute: 0, end_minute: 60 }],
				timezone: "Mars/Olympus",
				effective_rates: [{ effective_from: "2026-10-01T00:00:00.000Z", prompt: "0.000003" }],
			},
		});
		expect(imported?.timeBased).toEqual({
			effectiveRates: [
				{
					effectiveFrom: Date.parse("2026-10-01T00:00:00.000Z"),
					input: 3,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					unknownLegs: ["output", "cacheRead", "cacheWrite"],
				},
			],
		});
	});
});
