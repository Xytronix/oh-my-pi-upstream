import { describe, expect, it } from "bun:test";
import {
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
	effectiveReserveTokens,
	resolveBudgetReserveTokens,
	resolveInputBudgetTokens,
	resolveThresholdTokens,
	shouldCompact,
} from "@oh-my-pi/pi-agent-core/compaction/compaction";

const defaulted: CompactionSettings = { enabled: true, thresholdPercent: -1, keepRecentTokens: 20000 };
const cw = 19000;

/** Asserts the budget reserve, the threshold it implies, and that compaction triggers one token past it. */
function expectBudget(settings: CompactionSettings, reserve: number): void {
	expect(resolveBudgetReserveTokens(cw, settings)).toBe(reserve);
	expect(resolveThresholdTokens(cw, settings)).toBe(cw - reserve);
	expect(shouldCompact(cw - reserve, cw, settings)).toBe(false);
	expect(shouldCompact(cw - reserve + 1, cw, settings)).toBe(true);
}

describe("compaction reserve provenance", () => {
	it("honors an explicit reserve equal to the default on a small window", () => {
		// Proportional would be floor(19000 * 0.15) = 2850, but the user chose 16384.
		const settings = { ...defaulted, reserveTokens: 16384 };
		expect(effectiveReserveTokens(cw, settings)).toBe(16384);
		expectBudget(settings, 16384);
	});

	it.each([
		["omitted", defaulted],
		// Spreading the defaults must not materialize reserveTokens.
		["spread from defaults", { ...DEFAULT_COMPACTION_SETTINGS, thresholdPercent: -1 }],
	])("replaces a defaulted reserve (%s) with the proportional fallback", (_name, settings) => {
		expect(settings.reserveTokens).toBeUndefined();
		expect(effectiveReserveTokens(cw, settings)).toBe(16384);
		expectBudget(settings, 2850);
	});

	it("clamps the proportional fallback to >= 1 and the threshold below the window on tiny windows", () => {
		for (let window = 1; window <= 10; window++) {
			expect(resolveBudgetReserveTokens(window, defaulted)).toBeGreaterThanOrEqual(1);
			expect(resolveThresholdTokens(window, defaulted)).toBeLessThan(window);
		}
		// floor(6 * 0.15) = 0 clamps to 1.
		expect(resolveBudgetReserveTokens(6, defaulted)).toBe(1);
		expect(resolveThresholdTokens(6, defaulted)).toBe(5);
		expect(resolveBudgetReserveTokens(1, defaulted)).toBe(1);
		expect(resolveThresholdTokens(1, defaulted)).toBe(0);
	});

	it("recovers an explicit reserve that exceeds the window to the proportional reserve", () => {
		const settings = { ...defaulted, reserveTokens: 90000 };
		expect(effectiveReserveTokens(16385, settings)).toBe(90000);
		expect(resolveBudgetReserveTokens(16385, settings)).toBe(2457); // floor(16385 * 0.15)
	});

	it("caps the prompt budget and compaction trigger at a published input limit without reserving output from it", () => {
		// 1M total window, 272k published input cap: the window budget
		// (1M − 150k reserve) is looser, so the input cap alone bounds prompts.
		const settings: CompactionSettings = { ...DEFAULT_COMPACTION_SETTINGS };
		const cw = 1_000_000;
		const maxInput = 272_000;
		expect(resolveInputBudgetTokens(cw, settings, maxInput)).toBe(maxInput);
		expect(resolveThresholdTokens(cw, settings, maxInput)).toBe(maxInput);
		expect(shouldCompact(maxInput, cw, settings, maxInput)).toBe(false);
		expect(shouldCompact(maxInput + 1, cw, settings, maxInput)).toBe(true);
		// A percentage or fixed trigger above the cap is capped too.
		expect(resolveThresholdTokens(cw, { ...settings, thresholdPercent: 90 }, maxInput)).toBe(maxInput);
		expect(resolveThresholdTokens(cw, { ...settings, thresholdTokens: 500_000 }, maxInput)).toBe(maxInput);
		// An input cap looser than the window budget changes nothing.
		const windowBudget = cw - resolveBudgetReserveTokens(cw, settings);
		expect(resolveInputBudgetTokens(cw, settings, 990_000)).toBe(windowBudget);
		expect(resolveThresholdTokens(cw, settings, 990_000)).toBe(resolveThresholdTokens(cw, settings));
	});
});
