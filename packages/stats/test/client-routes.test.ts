import { afterEach, describe, expect, it, vi } from "bun:test";
import { getModelDashboardStats, getRecentRequests } from "../src/client/api";
import { formatMessageCost, isUnpricedMessage } from "../src/client/data/formatters";
import { collectModelRoutes, formatRoute, routeChoices } from "../src/client/data/routes";
import { summarizeRequests } from "../src/client/data/view-models";
import type { MessageStats } from "../src/client/types";

function request(overrides: Partial<MessageStats>): MessageStats {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId: "entry",
		folder: "/projects/x",
		model: "claude-opus-5-5",
		provider: "anthropic",
		api: "anthropic-messages",
		timestamp: 1_000,
		duration: 100,
		ttft: 10,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		route: "direct",
		rawProvider: "anthropic",
		rawModel: "claude-opus-5-5",
		costProvenance: "source",
		pricingReason: null,
		...overrides,
	};
}

describe("client route data", () => {
	it("formats hop chains and never guesses a missing route", () => {
		expect(formatRoute("bifrost→team-gateway")).toBe("bifrost → team-gateway");
		expect(formatRoute("direct")).toBe("direct");
		expect(formatRoute(undefined)).toBe("unknown");
	});

	it("collects model routes and keeps a selected route choosable after it leaves the data", () => {
		expect(
			collectModelRoutes([{ routes: ["direct", "bifrost"] }, { routes: ["bifrost→team-gateway", "direct"] }]),
		).toEqual(["bifrost", "bifrost→team-gateway", "direct"]);
		expect(routeChoices(["direct"], null)).toEqual(["direct"]);
		expect(routeChoices(["direct"], "direct")).toEqual(["direct"]);
		expect(routeChoices(["direct"], "bifrost")).toEqual(["direct", "bifrost"]);
	});
});

describe("client unpriced predicate", () => {
	it("trusts the stored unpriced marker instead of provider names", () => {
		const subscription = request({ provider: "xai-oauth", costProvenance: "catalog-public", costUnpriced: false });
		const free = request({ costProvenance: "catalog-free", costUnpriced: false });
		const unpriced = request({ provider: "factory-droid", costProvenance: "unpriced", costUnpriced: true });
		const unknownCounters = request({
			costProvenance: "unpriced",
			costUnpriced: true,
			usage: { ...request({}).usage, totalTokens: 0 },
		});
		expect(isUnpricedMessage(subscription)).toBe(false);
		expect(isUnpricedMessage(free)).toBe(false);
		expect(isUnpricedMessage(unpriced)).toBe(true);
		expect(isUnpricedMessage(unknownCounters)).toBe(true);
		expect(formatMessageCost(free)).toBe("$0");
		expect(formatMessageCost(unpriced)).toBe("N/A");
		expect(summarizeRequests([subscription, free, unpriced, unknownCounters]).unpriced).toBe(2);
	});
});

describe("request log prompt totals", () => {
	it("sums each request's uncached input and cache buckets once, separately from total tokens", () => {
		const claude = request({
			usage: {
				input: 2,
				output: 500,
				cacheRead: 151_640,
				cacheWrite: 2_827,
				totalTokens: 154_969,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const uncached = request({});
		const summary = summarizeRequests([claude, uncached]);
		expect(summary.promptTokens).toBe(154_469 + 10);
		expect(summary.tokens).toBe(154_969 + 15);
		expect(summarizeRequests([]).promptTokens).toBe(0);
	});
});

describe("client route-scoped API requests", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("sends the selected canonical route to the server instead of filtering only the loaded window", async () => {
		const urls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : input.toString());
					return Response.json([]);
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		await getRecentRequests(500, null, null);
		await getRecentRequests(500, ["omp"], "bifrost→team-gateway");
		await getModelDashboardStats("24h", null, "direct");
		expect(urls).toEqual([
			"/api/stats/recent?limit=500",
			`/api/stats/recent?limit=500&source=omp&route=${encodeURIComponent("bifrost→team-gateway")}`,
			"/api/stats/model-dashboard?range=24h&route=direct",
		]);
	});
});
