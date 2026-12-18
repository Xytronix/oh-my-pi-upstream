import { afterEach, describe, expect, it, vi } from "bun:test";
import {
	getCostDashboardStats,
	getToolDashboardStats,
	getUnifiedProjects,
	getUnifiedSessionDetail,
	getUnifiedSessions,
	getUnpricedModels,
} from "../src/client/api";
import { hostChoices } from "../src/client/app/ScopeFilters";
import {
	PROVENANCE_META,
	provenanceBreakdownTitle,
	provenanceTitle,
	summarizeUnpricedReasons,
} from "../src/client/data/pricing";
import {
	EMPTY_LIST_QUERY,
	effectiveSort,
	hasListFilters,
	type ListScope,
	listSearchParams,
	parseListQuery,
} from "../src/client/data/session-query";
import { healthTone, projectLabel, sessionAgentLabel, shortSessionId } from "../src/client/data/sessions";
import { buildHash, parseHash, sessionsHash } from "../src/client/data/useHashRoute";
import type { CostProvenance } from "../src/shared-types";

const SCOPE: ListScope = { range: "7d", sources: null, route: null, host: null };

describe("hash route host, route and list state", () => {
	it("persists host and route beside the source filter on every page", () => {
		const route = parseHash(
			`#/models?range=30d&source=omp&host=Windows&route=${encodeURIComponent("bifrost→team-gateway")}`,
		);
		expect(route.host).toBe("windows");
		expect(route.route).toBe("bifrost→team-gateway");
		expect(route.list).toEqual(EMPTY_LIST_QUERY);
		expect(buildHash(route)).toBe("#/models?range=30d&source=omp&host=windows&route=bifrost%E2%86%92team-gateway");
	});

	it("keeps list filters, sort and page only on the Sessions and Projects pages", () => {
		const hash =
			"#/sessions?range=all&project=git%3Agithub.com%2Fx%2Fy&agent=claude&model=gpt-6&tool=bash&q=merge&sort=cost&order=asc&page=3&sid=abc";
		const route = parseHash(hash);
		expect(route.list).toEqual({
			project: "git:github.com/x/y",
			agent: "claude",
			provider: null,
			model: "gpt-6",
			tool: "bash",
			q: "merge",
			sort: "cost",
			order: "asc",
			page: 3,
		});
		expect(route.sessionId).toBe("abc");
		expect(buildHash(route)).toBe(hash);
		// Another page drops the list state but keeps a session drawer link.
		expect(parseHash("#/models?range=all&project=x&page=2&sid=abc").list).toEqual(EMPTY_LIST_QUERY);
		expect(buildHash(parseHash("#/models?range=all&project=x&sid=abc"))).toBe("#/models?range=all&sid=abc");
	});

	it("falls back to defaults for invalid list values", () => {
		const list = parseListQuery(new URLSearchParams("page=0&order=sideways&agent=%20%20&q=a%01b"));
		expect(list).toEqual(EMPTY_LIST_QUERY);
		expect(parseListQuery(new URLSearchParams("page=12x")).page).toBe(1);
		expect(hasListFilters(EMPTY_LIST_QUERY)).toBe(false);
		expect(hasListFilters({ ...EMPTY_LIST_QUERY, tool: "bash" })).toBe(true);
		expect(hasListFilters({ ...EMPTY_LIST_QUERY, sort: "cost", page: 4 })).toBe(false);
	});

	it("links a filtered Sessions page under the current global filters", () => {
		const from = parseHash("#/tools?range=30d&source=omp&host=farm&route=direct");
		expect(sessionsHash(from, { tool: "bash", model: "gpt-6", sort: "toolErrors", order: "desc" })).toBe(
			"#/sessions?range=30d&source=omp&host=farm&route=direct&model=gpt-6&tool=bash&sort=toolErrors&order=desc",
		);
		const projects = parseHash("#/projects?range=all&sort=sessions&page=2");
		expect(sessionsHash(projects, { project: "unknown" })).toBe("#/sessions?range=all&project=unknown");
	});
});

describe("session list queries", () => {
	it("sends global and page filters with server sort and offset pagination", () => {
		const params = listSearchParams(
			"sessions",
			{ range: "30d", sources: ["omp", "agentsview"], route: "bifrost→team-gateway", host: "windows" },
			{ ...EMPTY_LIST_QUERY, project: "git:x", agent: "omp", model: "m", tool: "read", q: "fix", page: 3 },
			50,
		);
		expect(Object.fromEntries(params)).toEqual({
			range: "30d",
			source: "omp,agentsview",
			route: "bifrost→team-gateway",
			host: "windows",
			project: "git:x",
			agent: "omp",
			model: "m",
			tool: "read",
			q: "fix",
			sort: "startedAt",
			order: "desc",
			limit: "50",
			offset: "100",
		});
	});

	it("never sends a sort key the endpoint rejects", () => {
		expect(effectiveSort("projects", { ...EMPTY_LIST_QUERY, sort: "title" })).toEqual({
			sort: "cost",
			order: "desc",
		});
		expect(effectiveSort("sessions", { ...EMPTY_LIST_QUERY, sort: "sessions" })).toEqual({
			sort: "startedAt",
			order: "desc",
		});
		expect(effectiveSort("projects", { ...EMPTY_LIST_QUERY, sort: "sessions", order: "asc" })).toEqual({
			sort: "sessions",
			order: "asc",
		});
		const projectParams = listSearchParams("projects", SCOPE, { ...EMPTY_LIST_QUERY, project: "git:x" }, 50);
		expect(projectParams.has("project")).toBe(false);
	});
});

describe("session API requests", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("requests unified sessions, projects and detail pages and forwards the route filter everywhere", async () => {
		const urls: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			Object.assign(
				async (input: string | URL | Request) => {
					urls.push(input instanceof Request ? input.url : input.toString());
					return Response.json({});
				},
				{ preconnect: globalThis.fetch.preconnect },
			),
		);
		const routed: ListScope = { ...SCOPE, route: "bifrost→team-gateway", host: "windows" };
		await getUnifiedSessions(routed, { ...EMPTY_LIST_QUERY, sort: "cost" });
		await getUnifiedProjects(SCOPE, EMPTY_LIST_QUERY, undefined, 200);
		await getUnifiedSessionDetail(
			"omp:a/b",
			{ ...routed, range: "all" },
			{ requestPage: 2, gatewayPage: 1, pageSize: 50 },
		);
		await getCostDashboardStats("24h", null, "direct");
		await getUnpricedModels("24h", ["gateway"], "bifrost");
		await getToolDashboardStats("7d", null, null);
		const arrow = encodeURIComponent("bifrost→team-gateway");
		expect(urls).toEqual([
			`/api/stats/sessions?range=7d&route=${arrow}&host=windows&sort=cost&order=desc&limit=50&offset=0`,
			"/api/stats/projects?range=7d&sort=cost&order=desc&limit=200&offset=0",
			`/api/stats/sessions/omp%3Aa%2Fb?range=all&route=${arrow}&requestLimit=50&requestOffset=50&gatewayLimit=50&gatewayOffset=0`,
			"/api/stats/costs?range=24h&route=direct",
			"/api/stats/unpriced-models?range=24h&source=gateway&route=bifrost",
			"/api/stats/tools?range=7d",
		]);
	});
});

describe("session and pricing display helpers", () => {
	it("labels projects without guessing an identity", () => {
		expect(
			projectLabel({ id: "git:github.com/x/hybox", name: "hybox", cwd: null, gitRoot: null, gitRemote: null }),
		).toBe("hybox");
		expect(
			projectLabel({ id: "path:farm:/srv/app", name: null, cwd: "/srv/app/", gitRoot: null, gitRemote: null }),
		).toBe("app");
		expect(projectLabel({ id: null, name: null, cwd: null, gitRoot: null, gitRemote: null })).toBe("Unknown project");
		expect(sessionAgentLabel({ agent: "omp", agentName: "scout" })).toBe("omp · scout");
		expect(sessionAgentLabel({ agent: "claude", agentName: "claude" })).toBe("claude");
		expect(healthTone("A")).toBe("ok");
		expect(healthTone("C")).toBe("warn");
		expect(healthTone("F")).toBe("bad");
		expect(healthTone("?")).toBe("neutral");
		expect(shortSessionId("agentsview:0123456789abcdef")).toBe("01234567…");
		expect(shortSessionId("short")).toBe("short");
	});

	it("collects host choices and keeps a selected host choosable", () => {
		expect(hostChoices([{ hosts: ["farm", "mac"] }, { hosts: ["windows", "farm"] }], null)).toEqual([
			"farm",
			"mac",
			"windows",
		]);
		expect(hostChoices([{ hosts: ["farm"] }], "business")).toEqual(["business", "farm"]);
	});

	it("explains every provenance and keeps the pricer's reason in the tooltip", () => {
		const provenances: CostProvenance[] = [
			"source",
			"catalog-public",
			"catalog-gateway",
			"catalog-free",
			"no-usage",
			"non-billable",
			"unpriced",
		];
		for (const provenance of provenances) expect(PROVENANCE_META[provenance].description.length).toBeGreaterThan(10);
		expect(provenanceTitle("unpriced", "No exact priced catalog model")).toContain(
			"Reason: No exact priced catalog model",
		);
		expect(provenanceTitle("catalog-free", null)).toStartWith("Free:");
		expect(provenanceTitle("catalog-gateway", null)).toStartWith("Gateway catalog:");
		expect(provenanceTitle("non-billable", null)).toStartWith("Non-billable:");
		expect(
			provenanceBreakdownTitle({
				requests: 4,
				costProvenance: {
					source: 1,
					"catalog-public": 0,
					"catalog-gateway": 0,
					"catalog-free": 0,
					"no-usage": 2,
					"non-billable": 0,
					unpriced: 1,
				},
			}),
		).toBe("Recorded: 1 request\nNo usage: 2 requests\nUnpriced: 1 request");
	});

	it("summarizes unpriced usage per reason, busiest first", () => {
		const row = { provider: "Drex", route: "bifrost", totalTokens: 0, lastTimestamp: 1 };
		expect(
			summarizeUnpricedReasons([
				{ ...row, model: "a", reason: "Incomplete token counters", requests: 3 },
				{ ...row, model: "b", reason: "No exact priced catalog model", requests: 10 },
				{ ...row, model: "c", reason: "Incomplete token counters", requests: 4 },
				{ ...row, model: "d", reason: null, requests: 1 },
			]),
		).toEqual([
			{ reason: "No exact priced catalog model", requests: 10, models: 1 },
			{ reason: "Incomplete token counters", requests: 7, models: 2 },
			{ reason: "No reason recorded", requests: 1, models: 1 },
		]);
	});
});
