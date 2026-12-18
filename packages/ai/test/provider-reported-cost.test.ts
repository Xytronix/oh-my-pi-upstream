import { describe, expect, it } from "bun:test";
import { applyProviderReportedCost } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { Usage } from "@oh-my-pi/pi-ai/types";

function estimatedUsage(): Usage {
	return {
		input: 1000,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1100,
		cost: { input: 0.003, output: 0.0015, cacheRead: 0, cacheWrite: 0, total: 0.0045 },
	};
}

describe("applyProviderReportedCost for reportsUsageCost routes", () => {
	const route = { provider: "bifrost", reportsUsageCost: true };

	it("treats a reported zero as the authoritative charge", () => {
		const usage = estimatedUsage();
		applyProviderReportedCost(route, usage, { cost: 0 });
		expect(usage.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
	});

	it("accepts Bifrost's object form by its total", () => {
		const usage = estimatedUsage();
		applyProviderReportedCost(route, usage, { cost: { input_cost: 0.01, output_cost: 0.01, total_cost: 0.02 } });
		expect(usage.cost.total).toBe(0.02);
		expect(usage.cost.input + usage.cost.output).toBeCloseTo(0.02, 12);
	});

	it("keeps the estimate when the report is absent, totalless, or invalid", () => {
		for (const rawUsage of [{}, { cost: {} }, { cost: -1 }, { cost: "0.1" }]) {
			const usage = estimatedUsage();
			applyProviderReportedCost(route, usage, rawUsage);
			expect(usage.cost.total).toBe(0.0045);
		}
	});

	it("ignores reports on routes that do not declare them", () => {
		const usage = estimatedUsage();
		applyProviderReportedCost({ provider: "bifrost" }, usage, { cost: 0 });
		expect(usage.cost.total).toBe(0.0045);
	});
});
