import { describe, expect, it } from "bun:test";
import {
	currentRouteFilter,
	currentSourceFilter,
	hasStatsFilter,
	includesSource,
	parseRouteFilter,
	parseSourceFilter,
	sourcePredicate,
	withSourceFilter,
	withStatsFilter,
} from "../src/sources/filter";

describe("stats source filter", () => {
	it("whitelists a canonical comma list and rejects empty or unknown entries", () => {
		expect(parseSourceFilter(null)).toBeNull();
		expect(parseSourceFilter(" omp,agentsview,omp,gateway ")).toEqual(["omp", "agentsview", "gateway"]);
		for (const invalid of [
			"",
			"all",
			"OMP",
			"unknown",
			"omp,",
			",gateway",
			"omp,,gateway",
			"omp'); DROP TABLE messages;--",
		]) {
			expect(() => parseSourceFilter(invalid)).toThrow("Invalid source filter");
		}
	});

	it("binds sources rather than interpolating values into SQL", () => {
		expect(sourcePredicate()).toEqual({ sql: "1", params: [] });
		withSourceFilter(["agentsview", "gateway"], () => {
			expect(sourcePredicate("m.source")).toEqual({ sql: "m.source IN (?, ?)", params: ["agentsview", "gateway"] });
			expect(includesSource("omp")).toBe(false);
			expect(includesSource("gateway")).toBe(true);
		});
		expect(currentSourceFilter()).toBeNull();
	});

	it("validates route hop chains by shape and binds them beside sources", () => {
		expect(parseRouteFilter(null)).toBeNull();
		expect(parseRouteFilter(" direct,bifrost→team-gateway,direct ")).toEqual(["direct", "bifrost→team-gateway"]);
		// ASCII and spaced arrows normalize to the stored canonical `→` before binding.
		expect(parseRouteFilter("bifrost->team-gateway,bifrost → team-gateway,bifrost -> team-gateway")).toEqual([
			"bifrost→team-gateway",
		]);
		for (const invalid of [
			"",
			"direct,",
			"a b",
			"->bifrost",
			"bifrost->",
			"→bifrost",
			"bifrost→",
			"bifrost→→team-gateway",
			"x');--",
			"a".repeat(201),
		]) {
			expect(() => parseRouteFilter(invalid)).toThrow("Invalid route filter");
		}
		expect(() => parseRouteFilter(Array.from({ length: 33 }, (_, index) => `r${index}`).join(","))).toThrow(
			"Invalid route filter",
		);

		withStatsFilter({ sources: null, routes: ["bifrost→team-gateway"] }, () => {
			expect(hasStatsFilter()).toBe(true);
			expect(currentSourceFilter()).toBeNull();
			expect(sourcePredicate()).toEqual({ sql: "route IN (?)", params: ["bifrost→team-gateway"] });
			expect(sourcePredicate("m.source", "m.route")).toEqual({
				sql: "m.route IN (?)",
				params: ["bifrost→team-gateway"],
			});
		});
		withStatsFilter({ sources: ["omp"], routes: ["direct", "bifrost"] }, () => {
			expect(sourcePredicate("m.source", "m.route")).toEqual({
				sql: "m.source IN (?) AND m.route IN (?, ?)",
				params: ["omp", "direct", "bifrost"],
			});
		});
		withSourceFilter(["gateway"], () => {
			expect(currentRouteFilter()).toBeNull();
			expect(sourcePredicate()).toEqual({ sql: "source IN (?)", params: ["gateway"] });
		});
		expect(hasStatsFilter()).toBe(false);
	});

	it("isolates concurrent asynchronous reads and restores a nested scope", async () => {
		const gate = Promise.withResolvers<void>();
		const first = withSourceFilter(["omp"], async () => {
			await gate.promise;
			expect(currentSourceFilter()).toEqual(["omp"]);
			await withSourceFilter(["agentsview"], async () => {
				await Promise.resolve();
				expect(currentSourceFilter()).toEqual(["agentsview"]);
			});
			expect(currentSourceFilter()).toEqual(["omp"]);
		});
		const second = withSourceFilter(["gateway"], async () => {
			await Promise.resolve();
			expect(currentSourceFilter()).toEqual(["gateway"]);
			gate.resolve();
		});
		await Promise.all([first, second]);
		expect(currentSourceFilter()).toBeNull();
	});
});
