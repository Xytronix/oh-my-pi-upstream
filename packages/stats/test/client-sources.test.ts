import { describe, expect, it } from "bun:test";
import { buildGatewaySubsets, excludedGatewayNote, gatewayStatusTone } from "../src/client/data/gateway";
import { EMPTY_LIST_QUERY } from "../src/client/data/session-query";
import {
	describeSources,
	formatSourceParam,
	normalizeSources,
	parseSourceParam,
	toggleSource,
} from "../src/client/data/sources";
import { buildHash, parseHash } from "../src/client/data/useHashRoute";
import type { GatewayTotals } from "../src/shared-types";

describe("client source selection", () => {
	it("normalizes to canonical order and folds none or every source into all", () => {
		expect(normalizeSources(["gateway", "omp", "gateway"])).toEqual(["omp", "gateway"]);
		expect(normalizeSources(["bogus"])).toBeNull();
		expect(normalizeSources([])).toBeNull();
		expect(normalizeSources(["agentsview", "gateway", "omp"])).toBeNull();
	});

	it("narrows from all, toggles within a selection and falls back to all", () => {
		expect(toggleSource(null, "gateway")).toEqual(["gateway"]);
		expect(toggleSource(["gateway"], "omp")).toEqual(["omp", "gateway"]);
		expect(toggleSource(["omp", "gateway"], "omp")).toEqual(["gateway"]);
		expect(toggleSource(["gateway"], "gateway")).toBeNull();
		expect(toggleSource(["omp", "gateway"], "agentsview")).toBeNull();
	});

	it("round-trips the source URL parameter", () => {
		expect(formatSourceParam(null)).toBeNull();
		expect(formatSourceParam(["omp", "agentsview"])).toBe("omp,agentsview");
		expect(parseSourceParam("agentsview,omp")).toEqual(["omp", "agentsview"]);
		expect(parseSourceParam(null)).toBeNull();
		expect(parseSourceParam("all")).toBeNull();
	});

	it("describes a selection in prose", () => {
		expect(describeSources(null)).toBe("all sources");
		expect(describeSources(["gateway"])).toBe("Gateway");
		expect(describeSources(["omp", "agentsview"])).toBe("omp and AgentsView");
	});
});

describe("hash route source filter", () => {
	it("persists the selection beside the range and drops it for all sources", () => {
		const filtered = parseHash("#/gateway?range=7d&source=gateway,omp");
		expect(filtered).toEqual({
			section: "gateway",
			range: "7d",
			sources: ["omp", "gateway"],
			host: null,
			route: null,
			session: null,
			list: EMPTY_LIST_QUERY,
			sessionId: null,
		});
		expect(buildHash(filtered)).toBe("#/gateway?range=7d&source=omp,gateway");

		const all = parseHash("#/overview?range=24h&source=omp,agentsview,gateway");
		expect(all.sources).toBeNull();
		expect(buildHash(all)).toBe("#/overview?range=24h");
	});

	it("keeps the source filter on trace deep links", () => {
		const route = parseHash("#/traces?range=24h&source=omp&s=%2Ftmp%2Fs.jsonl");
		expect(route).toEqual({
			section: "traces",
			range: "24h",
			sources: ["omp"],
			host: null,
			route: null,
			session: "/tmp/s.jsonl",
			list: EMPTY_LIST_QUERY,
			sessionId: null,
		});
		expect(buildHash(route)).toBe("#/traces?range=24h&source=omp&s=%2Ftmp%2Fs.jsonl");
	});
});

function gatewayTotals(overrides: Partial<GatewayTotals>): GatewayTotals {
	return {
		totalRequests: 0,
		totalInputTokens: null,
		totalOutputTokens: null,
		totalCacheReadTokens: null,
		totalCacheWriteTokens: null,
		totalTokens: null,
		totalCost: null,
		unknownTokenRequests: 0,
		linkedRequests: 0,
		retryRequests: 0,
		gatewayOnlyRequests: 0,
		pendingRequests: 0,
		avgLatency: null,
		avgUpstreamLatency: null,
		unjournaledRequests: 0,
		unjournaledGateway: {
			additive: false,
			totalRequests: 0,
			totalInputTokens: null,
			totalOutputTokens: null,
			totalCacheReadTokens: null,
			totalCacheWriteTokens: null,
			totalTokens: null,
			totalCost: null,
			unknownTokenRequests: 0,
			unpricedRequests: 0,
		},
		linkedCost: null,
		retryCost: null,
		gatewayOnlyCost: null,
		pendingCost: null,
		clientSideFailureAfterGatewaySuccessRequests: 0,
		...overrides,
	};
}

describe("gateway view models", () => {
	it("partitions observed requests and marks which subsets reach dashboard totals", () => {
		const totals = gatewayTotals({
			totalRequests: 10,
			linkedRequests: 4,
			gatewayOnlyRequests: 3,
			pendingRequests: 1,
			unjournaledRequests: 2,
			linkedCost: 1.5,
			gatewayOnlyCost: 2,
			unjournaledGateway: { ...gatewayTotals({}).unjournaledGateway, totalRequests: 2, totalCost: 0.25 },
		});
		const subsets = buildGatewaySubsets(totals);
		expect(subsets.map(subset => [subset.key, subset.requests, subset.observedCost])).toEqual([
			["linked", 4, 1.5],
			["gatewayOnly", 3, 2],
			["pending", 1, null],
			["excluded", 2, 0.25],
		]);
		expect(subsets.reduce((sum, subset) => sum + subset.requests, 0)).toBe(totals.totalRequests);
		expect(subsets.find(subset => subset.key === "excluded")?.accounting).toBe("Never counted");
	});

	it("explains excluded traffic without inventing an unknown charge", () => {
		expect(excludedGatewayNote(1, null)).toBe(
			"The gateway also saw 1 request from journaled clients that no journal recorded. They are excluded and never added to these totals.",
		);
		expect(excludedGatewayNote(17_701, 2.34)).toContain(
			"17,701 requests from journaled clients that no journal recorded ($2.34 observed)",
		);
	});

	it("maps raw upstream statuses to badge tones", () => {
		expect(gatewayStatusTone("success")).toBe("ok");
		expect(gatewayStatusTone(" Error ")).toBe("bad");
		expect(gatewayStatusTone("cancelled")).toBe("warn");
		expect(gatewayStatusTone(null)).toBe("neutral");
	});
});
