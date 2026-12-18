import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { getDashboardStats } from "../src/aggregator";
import { getDailyActivity, initDb, insertMessageStats, insertToolCalls, insertUserMessageStats } from "../src/db";
import { printStatsSummary } from "../src/index";
import { refreshRollups } from "../src/rollup";
import { handleApi } from "../src/server";
import type {
	DashboardStats,
	FrustrationDashboardStats,
	GainDashboardStats,
	GatewayStats,
	ModelStats,
	ProviderDashboardStats,
	ProviderWindowStats,
	SessionSummary,
	SourcesStats,
	StatsSource,
	ToolDashboardStats,
	UnpricedModelStats,
} from "../src/shared-types";
import { withSourceFilter } from "../src/sources/filter";
import type { MessageStats, RequestDetails } from "../src/types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-sources-api-");

const HOUR_MS = 60 * 60 * 1000;
type FixtureId = "omp" | "agentsview" | "gateway" | "unknown" | "old";

async function seedSources() {
	const database = await initDb();
	const now = Date.now();
	const fixtures: { id: FixtureId; source: StatsSource; input: number; timestamp: number; unknown?: boolean }[] = [
		{ id: "omp", source: "omp", input: 100, timestamp: now - 10_000 },
		{ id: "agentsview", source: "agentsview", input: 200, timestamp: now - 20_000 },
		{ id: "gateway", source: "gateway", input: 300, timestamp: now - 30_000 },
		{ id: "unknown", source: "gateway", input: 0, timestamp: now - 40_000, unknown: true },
		{ id: "old", source: "agentsview", input: 400, timestamp: now - 48 * HOUR_MS },
	];
	const messages: MessageStats[] = fixtures.map(fixture => ({
		sessionFile: `/tmp/stats-sources-api/${fixture.id}.jsonl`,
		entryId: fixture.id,
		folder: `/projects/${fixture.source}`,
		model: `model-${fixture.source}`,
		provider: `provider-${fixture.source}`,
		api: "openai-completions",
		timestamp: fixture.timestamp,
		duration: 1000,
		ttft: 100,
		stopReason: fixture.unknown || fixture.id === "old" ? "error" : "stop",
		errorMessage: fixture.unknown || fixture.id === "old" ? "source fixture error" : null,
		usage: {
			input: fixture.input,
			output: fixture.input / 5,
			cacheRead: fixture.input / 10,
			cacheWrite: 0,
			totalTokens: fixture.input * 1.3,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: fixture.input / 100 },
		},
		agentType: "main",
	}));
	insertMessageStats(messages);
	const update = database.query("UPDATE messages SET source = ?, estimated = ?, tokens_known = ? WHERE entry_id = ?");
	const ids = new Map<FixtureId, number>();
	for (const fixture of fixtures) {
		update.run(fixture.source, fixture.source === "omp" ? 0 : 1, fixture.unknown ? 0 : 1, fixture.id);
		const row = database.query("SELECT id FROM messages WHERE entry_id = ?").get(fixture.id) as { id: number } | null;
		if (!row) throw new Error(`Missing source fixture ${fixture.id}`);
		ids.set(fixture.id, row.id);
	}
	for (const source of ["omp", "agentsview", "gateway"]) {
		database.query("INSERT INTO source_ingests (source, ingested_at) VALUES (?, ?)").run(source, now);
	}
	return { database, now, ids, messages };
}

async function api<T>(route: string): Promise<T> {
	const response = await handleApi(new Request(`http://stats.test${route}`));
	expect(response.status).toBe(200);
	return response.json() as Promise<T>;
}

describe("unified stats sources API", () => {
	it("returns additive per-source totals, unknown-usage counts, and last-ingest timestamps in the selected range", async () => {
		const { now } = await seedSources();
		await refreshRollups();
		const day = await api<SourcesStats>("/api/stats/sources?range=24h");
		expect(
			day.sources.map(source => [source.source, source.totalRequests, source.totalTokens, source.totalCost]),
		).toEqual([
			["omp", 1, 130, 1],
			["agentsview", 1, 260, 2],
			["gateway", 2, 390, 3],
		]);
		expect(day.sources.every(source => source.lastIngestedAt === now)).toBe(true);
		expect(day.sources.find(source => source.source === "gateway")).toMatchObject({
			estimatedRequests: 2,
			unknownTokenRequests: 1,
		});
		// Priced and unpriced requests partition every source's total; storage owns which side a fixture lands on.
		for (const source of day.sources) {
			expect(source.pricedRequests + source.unpricedRequests).toBe(source.totalRequests);
			expect(source.freeRequests).toBeLessThanOrEqual(source.pricedRequests);
		}
		const selected = await api<SourcesStats>("/api/stats/sources?range=all&source=agentsview,gateway");
		expect(selected.sources.map(source => [source.source, source.totalRequests])).toEqual([
			["agentsview", 2],
			["gateway", 2],
		]);
		expect(selected.sources[0]?.totalTokens).toBe(780);
		const dashboard = await api<DashboardStats & SourcesStats>("/api/stats?range=24h");
		expect(dashboard.overall.totalRequests).toBe(4);
		expect(dashboard.sources).toEqual(day.sources);
	});

	it("filters rollup-backed dashboards and raw request reads without leaking concurrent scopes", async () => {
		const { ids } = await seedSources();
		await refreshRollups();
		const selections = ["omp", "agentsview", "gateway", "omp,agentsview"];
		const stats = await Promise.all(
			selections.map(source => api<DashboardStats>(`/api/stats?range=all&source=${source}`)),
		);
		expect(stats.map(value => value.overall.totalRequests)).toEqual([1, 2, 2, 3]);
		for (let index = 0; index < selections.length; index++) {
			const selected = selections[index]!.split(",");
			expect(stats[index]!.byModel.every(row => selected.some(source => row.model === `model-${source}`))).toBe(
				true,
			);
			expect(
				stats[index]!.byFolder.every(row => selected.some(source => row.folder === `/projects/${source}`)),
			).toBe(true);
			expect(stats[index]!.timeSeries.reduce((sum, point) => sum + point.requests, 0)).toBe([1, 2, 2, 3][index]);
		}
		expect((await api<DashboardStats>("/api/stats?range=all")).overall.totalRequests).toBe(5);
		const recent = await api<MessageStats[]>("/api/stats/recent?source=gateway&limit=2");
		expect(recent.map(message => message.entryId)).toEqual(["gateway", "unknown"]);
		expect(recent[1]).toMatchObject({ source: "gateway", estimated: true, tokensKnown: false });
		expect(await api<MessageStats[]>("/api/stats/errors?source=agentsview&range=24h")).toEqual([]);
		expect((await api<MessageStats[]>("/api/stats/errors?source=agentsview&range=all"))[0]?.entryId).toBe("old");
		const detail = await api<RequestDetails>(`/api/request/${ids.get("agentsview")}?source=agentsview`);
		expect(detail).toMatchObject({ source: "agentsview", tokensKnown: true, messages: [], output: null });
		const excluded = await handleApi(new Request(`http://stats.test/api/request/${ids.get("omp")}?source=gateway`));
		expect(excluded.status).toBe(404);
	});

	it("filters raw daily fallback and tools by their joined assistant source, with orphan tools local to OMP", async () => {
		const { database, messages } = await seedSources();
		insertToolCalls(
			messages.slice(0, 3).map(message => ({
				sessionFile: message.sessionFile,
				entryId: message.entryId,
				toolCallId: `tool-${message.entryId}`,
				folder: message.folder,
				toolName: `read-${message.entryId}`,
				model: message.model,
				provider: message.provider,
				timestamp: message.timestamp,
				agentType: message.agentType,
				callsInTurn: 1,
				argsChars: 10,
			})),
		);
		insertToolCalls([
			{
				sessionFile: "/tmp/orphan.jsonl",
				entryId: "missing-assistant",
				toolCallId: "orphan",
				folder: "/projects/omp",
				toolName: "local-orphan",
				model: "model-omp",
				provider: "provider-omp",
				timestamp: Date.now(),
				agentType: "main",
				callsInTurn: 1,
				argsChars: 0,
			},
		]);
		await refreshRollups();
		const importedTools = await api<ToolDashboardStats>("/api/stats/tools?range=all&source=agentsview");
		expect(importedTools.byTool.map(tool => tool.tool)).toEqual(["read-agentsview"]);
		const localTools = await api<ToolDashboardStats>("/api/stats/tools?range=all&source=omp");
		expect(localTools.byTool.map(tool => tool.tool).sort()).toEqual(["local-orphan", "read-omp"]);
		const dirty = database.query("INSERT OR IGNORE INTO rollup_dirty (bucket) VALUES (?)");
		for (let index = 0; index < 100; index++) dirty.run(index * HOUR_MS);
		const days = await withSourceFilter(["gateway"], () => getDailyActivity(1));
		expect(days.reduce((sum, day) => sum + day.requests, 0)).toBe(2);
		expect(days.reduce((sum, day) => sum + day.totalTokens, 0)).toBe(390);
	});

	it("does not expose local-only frustration, gain, windows, or traces when OMP is excluded", async () => {
		const { now, messages } = await seedSources();
		insertUserMessageStats([
			{
				sessionFile: messages[0]!.sessionFile,
				entryId: "user",
				folder: "/projects/omp",
				timestamp: now,
				model: "model-omp",
				provider: "provider-omp",
				chars: 6,
				words: 1,
				yelling: 1,
				profanity: 1,
				anguish: 0,
				negation: 0,
				repetition: 0,
				blame: 0,
				prose: "FAILED",
				proseHash: Bun.hash("FAILED").toString(16),
			},
		]);
		await Bun.write(
			path.join(path.dirname(getStatsDbPath()), "snapcompact-savings.jsonl"),
			`${JSON.stringify({
				ts: now,
				session: messages[0]!.sessionFile,
				provider: "provider-omp",
				model: "model-omp",
				toolCallId: "saved",
				savedTokens: 100,
			})}\n`,
		);
		expect((await api<FrustrationDashboardStats>("/api/stats/frustration?range=all")).overall.messages).toBe(1);
		expect((await api<GainDashboardStats>("/api/stats/gain?range=all")).overall.savedTokens).toBe(100);
		const frustration = await api<FrustrationDashboardStats>("/api/stats/frustration?source=gateway");
		expect(frustration.overall.messages).toBe(0);
		expect(frustration.byModel).toEqual([]);
		expect(frustration.job.total).toBe(0);
		const gain = await api<GainDashboardStats>("/api/stats/gain?source=agentsview");
		expect(gain.overall.savedTokens).toBe(0);
		expect(gain.projects).toEqual([]);
		expect(await api<ProviderWindowStats>("/api/stats/provider-windows?source=gateway")).toEqual({
			windowInsights: [],
			usageSeries: [],
		});
		expect(await api<unknown[]>("/api/sessions?source=agentsview")).toEqual([]);
		const trace = await handleApi(new Request("http://stats.test/api/session/trace?file=anything&source=gateway"));
		expect(trace.status).toBe(404);
		const judge = await handleApi(
			new Request("http://stats.test/api/frustration/judge?source=gateway", {
				method: "POST",
				headers: { "X-Omp-Stats-Action": "1" },
			}),
		);
		expect(judge.status).toBe(400);
	});

	it("rejects invalid source lists before executing stats queries", async () => {
		for (const value of ["", "unknown", "all", "omp,", "omp,gateway,not-a-source"]) {
			const response = await handleApi(
				new Request(`http://stats.test/api/stats/sources?source=${encodeURIComponent(value)}`),
			);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: expect.stringContaining("Invalid source filter") });
		}
	});

	it("includes source totals in the shared JSON payload and exported CLI summary", async () => {
		await seedSources();
		await refreshRollups();
		// Both CLI entrypoints serialize this same exported dashboard function.
		const json = JSON.parse(JSON.stringify(await getDashboardStats("all"))) as DashboardStats & SourcesStats;
		expect(json.sources.map(source => source.source)).toEqual(["omp", "agentsview", "gateway"]);
		expect(json.sources.reduce((sum, source) => sum + source.totalRequests, 0)).toBe(json.overall.totalRequests);
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			await printStatsSummary();
			const output = log.mock.calls.map(call => call.join(" ")).join("\n");
			expect(output).toContain("By Source (additive requests):");
			expect(output).toContain("omp: 1 reqs");
			expect(output).toContain("agentsview: 1 reqs");
			expect(output).toContain("gateway: 2 reqs");
			expect(output).toContain("1 unknown-token reqs");
		} finally {
			log.mockRestore();
		}
	});
});

interface GatewayFixture {
	id: string;
	timestamp: number;
	app: string;
	virtualKey: string;
	status: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	tokens?: number;
	cost?: number;
	latency?: number;
	upstreamLatency?: number;
	linkedId?: number;
	promotedId?: number;
}

describe("gateway observational API", () => {
	it("keeps gateway facts non-additive, attributes sources, and aggregates dimensions and latency", async () => {
		const { database, now, ids } = await seedSources();
		const fixtures: GatewayFixture[] = [
			{
				id: "linked-omp",
				timestamp: now,
				app: "omp",
				virtualKey: "primary",
				status: "success",
				input: 100,
				output: 20,
				cacheRead: 10,
				tokens: 130,
				cost: 1,
				latency: 100,
				upstreamLatency: 70,
				linkedId: ids.get("omp"),
			},
			{
				id: "linked-av",
				timestamp: now,
				app: "agentsview",
				virtualKey: "primary",
				status: "success",
				input: 200,
				output: 40,
				cacheRead: 20,
				tokens: 260,
				cost: 2,
				latency: 300,
				upstreamLatency: 150,
				linkedId: ids.get("agentsview"),
			},
			{
				id: "promoted",
				timestamp: now,
				app: "other",
				virtualKey: "secondary",
				status: "success",
				input: 300,
				output: 60,
				cacheRead: 30,
				tokens: 390,
				cost: 3,
				latency: 200,
				upstreamLatency: 120,
				promotedId: ids.get("gateway"),
			},
			{ id: "pending", timestamp: now, app: "other", virtualKey: "secondary", status: "pending", latency: 400 },
			{
				id: "unknown-promoted",
				timestamp: now,
				app: "other",
				virtualKey: "secondary",
				status: "error",
				promotedId: ids.get("unknown"),
			},
			{
				id: "old-pending",
				timestamp: now - 48 * HOUR_MS,
				app: "old",
				virtualKey: "old",
				status: "pending",
				latency: 9000,
			},
		];
		const insert = database.query(`INSERT INTO gateway_requests
			(source_id, timestamp, object_type, provider, model, virtual_key_name, user_agent, app,
			prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost,
			latency, upstream_latency, status, stop_reason, linked_message_id, promoted_message_id, ingested_at)
			VALUES (?, ?, 'chat.completion', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
		for (const fixture of fixtures) {
			insert.run(
				fixture.id,
				fixture.timestamp,
				`provider-${fixture.app}`,
				`model-${fixture.app}`,
				fixture.virtualKey,
				`${fixture.app}/test`,
				fixture.app,
				fixture.input ?? null,
				fixture.output ?? null,
				fixture.cacheRead ?? null,
				fixture.input === undefined ? null : 0,
				fixture.tokens ?? null,
				fixture.cost ?? null,
				fixture.latency ?? null,
				fixture.upstreamLatency ?? null,
				fixture.status,
				fixture.status === "success" ? "stop" : null,
				fixture.linkedId ?? null,
				fixture.promotedId ?? null,
				now,
			);
		}
		const gateway = await api<GatewayStats>("/api/stats/gateway?range=24h");
		expect(gateway).toMatchObject({
			view: "gateway",
			additive: false,
			sourceAttribution: "linked-message-or-retry-message-or-promoted-message-otherwise-gateway",
		});
		expect(gateway.totals).toMatchObject({
			totalRequests: 5,
			totalInputTokens: 600,
			totalOutputTokens: 120,
			totalCacheReadTokens: 60,
			totalTokens: 780,
			totalCost: 6,
			linkedRequests: 2,
			gatewayOnlyRequests: 2,
			pendingRequests: 1,
			unknownTokenRequests: 2,
			avgLatency: 250,
		});
		expect(gateway.latency).toEqual({ samples: 4, p50: 200, p95: 400 });
		expect(gateway.upstreamLatency).toEqual({ samples: 3, p50: 120, p95: 150 });
		expect(gateway.byClient.find(row => row.app === "other")).toMatchObject({ totalRequests: 3 });
		expect(gateway.byVirtualKey.find(row => row.virtualKeyName === "primary")).toMatchObject({ totalRequests: 2 });
		expect(gateway.byProvider.find(row => row.provider === "provider-other")).toMatchObject({ totalRequests: 3 });
		expect(gateway.byModel.find(row => row.model === "model-omp")).toMatchObject({ totalRequests: 1 });
		expect(gateway.byStatus.find(row => row.status === "error")).toMatchObject({
			totalRequests: 1,
			totalTokens: null,
			totalCost: null,
		});
		const local = await api<GatewayStats>("/api/stats/gateway?source=omp&range=24h");
		expect(local.totals).toMatchObject({
			totalRequests: 1,
			linkedRequests: 1,
			gatewayOnlyRequests: 0,
			totalTokens: 130,
		});
		const only = await api<GatewayStats>("/api/stats/gateway?source=gateway&range=24h");
		expect(only.totals).toMatchObject({
			totalRequests: 3,
			linkedRequests: 0,
			gatewayOnlyRequests: 2,
			pendingRequests: 1,
			totalTokens: 390,
		});
		expect((await api<GatewayStats>("/api/stats/gateway?source=gateway&range=all")).totals.totalRequests).toBe(4);
		expect(
			(await api<SourcesStats>("/api/stats/sources?range=24h")).sources.reduce(
				(sum, row) => sum + row.totalRequests,
				0,
			),
		).toBe(4);
	});

	it("counts incomplete usage without inventing missing gateway measurements", async () => {
		const database = await initDb();
		database
			.query(`INSERT INTO gateway_requests
			(source_id, timestamp, object_type, prompt_tokens, total_tokens, ingested_at)
			VALUES ('partial', ?, 'chat.completion', 7, 7, ?)`)
			.run(Date.now(), Date.now());
		const gateway = await api<GatewayStats>("/api/stats/gateway?source=gateway&range=all");
		expect(gateway.totals).toMatchObject({
			totalRequests: 1,
			totalInputTokens: 7,
			totalOutputTokens: null,
			totalTokens: 7,
			totalCost: null,
			unknownTokenRequests: 1,
			pendingRequests: 1,
		});
		expect(gateway.latency).toEqual({ samples: 0, p50: null, p95: null });
	});

	it("returns null unknown measurements and empty groupings when no gateway traffic is selected", async () => {
		await initDb();
		const gateway = await api<GatewayStats>("/api/stats/gateway?source=agentsview&range=all");
		expect(gateway.totals).toMatchObject({
			totalRequests: 0,
			totalTokens: null,
			totalCost: null,
			unknownTokenRequests: 0,
			linkedRequests: 0,
			gatewayOnlyRequests: 0,
			pendingRequests: 0,
		});
		expect(gateway.latency).toEqual({ samples: 0, p50: null, p95: null });
		expect(gateway.byClient).toEqual([]);
		expect(gateway.byStatus).toEqual([]);
	});
});

interface RouteFixture {
	id: string;
	source: StatsSource;
	model: string;
	provider: string;
	route: string;
	rawProvider: string;
	rawModel: string;
	cost: number;
	provenance: "source" | "catalog-public" | "catalog-free" | "unpriced";
	reason: string | null;
	tokens: number;
}

const UNPRICED_REASON = "No exact priced catalog model";

/** One canonical model over two routes, an unpriced gateway-routed model, and a catalog-free model. */
const ROUTE_FIXTURES: RouteFixture[] = [
	{
		id: "opus-direct",
		source: "omp",
		model: "claude-opus-5-5",
		provider: "anthropic",
		route: "direct",
		rawProvider: "anthropic",
		rawModel: "claude-opus-5-5",
		cost: 1,
		provenance: "source",
		reason: null,
		tokens: 100,
	},
	{
		id: "opus-bifrost",
		source: "omp",
		model: "claude-opus-5-5",
		provider: "anthropic",
		route: "bifrost→team-gateway",
		rawProvider: "bifrost",
		rawModel: "team-gateway/anthropic/claude-opus-5-5",
		cost: 2,
		provenance: "catalog-public",
		reason: null,
		tokens: 200,
	},
	{
		id: "luna",
		source: "gateway",
		model: "gpt-6-luna",
		provider: "factory-droid",
		route: "bifrost",
		rawProvider: "bifrost",
		rawModel: "factory/gpt-6-luna",
		cost: 0,
		provenance: "unpriced",
		reason: UNPRICED_REASON,
		tokens: 400,
	},
	{
		id: "free",
		source: "omp",
		model: "free-model",
		provider: "openrouter",
		route: "direct",
		rawProvider: "openrouter",
		rawModel: "free-model:free",
		cost: 0,
		provenance: "catalog-free",
		reason: null,
		tokens: 800,
	},
];

/** Store rows exactly as storage serializes canonical identity, independent of ingest normalization. */
async function seedRoutes() {
	const database = await initDb();
	const now = Date.now();
	insertMessageStats(
		ROUTE_FIXTURES.map((fixture, index) => ({
			sessionFile: `/tmp/stats-routes-api/${fixture.id}.jsonl`,
			entryId: fixture.id,
			folder: "/projects/routes",
			model: fixture.rawModel,
			provider: fixture.rawProvider,
			api: "openai-completions",
			timestamp: now - (index + 1) * 1_000,
			duration: 1000,
			ttft: 100,
			stopReason: "stop",
			errorMessage: null,
			usage: {
				input: fixture.tokens,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: fixture.tokens,
				cost: { input: fixture.cost, output: 0, cacheRead: 0, cacheWrite: 0, total: fixture.cost },
			},
			agentType: "main",
		})),
	);
	const update = database.query(`UPDATE messages SET source = ?, model = ?, provider = ?, route = ?,
		raw_provider = ?, raw_model = ?, cost_total = ?, cost_input = ?, cost_unpriced = ?, cost_provenance = ?,
		pricing_reason = ?, input_tokens = ?, total_tokens = ?, tokens_known = 1 WHERE entry_id = ?`);
	for (const fixture of ROUTE_FIXTURES) {
		update.run(
			fixture.source,
			fixture.model,
			fixture.provider,
			fixture.route,
			fixture.rawProvider,
			fixture.rawModel,
			fixture.cost,
			fixture.cost,
			fixture.provenance === "unpriced" ? 1 : 0,
			fixture.provenance,
			fixture.reason,
			fixture.tokens,
			fixture.tokens,
			fixture.id,
		);
	}
	await refreshRollups();
	return { database, now };
}

function routeQuery(route: string): string {
	return `route=${encodeURIComponent(route)}`;
}

function opus(models: ModelStats[]): ModelStats | undefined {
	return models.find(row => row.model === "claude-opus-5-5");
}

describe("canonical route and pricing API", () => {
	it("groups one canonical model across routes and keeps route its own dimension", async () => {
		await seedRoutes();
		const models = await api<ModelStats[]>("/api/stats/models?range=all");
		expect(models.filter(row => row.model === "claude-opus-5-5")).toHaveLength(1);
		expect(opus(models)).toMatchObject({
			provider: "anthropic",
			routes: ["bifrost→team-gateway", "direct"],
			totalRequests: 2,
			totalCost: 3,
			totalInputTokens: 300,
		});
		const providers = await api<ProviderDashboardStats>("/api/stats/providers?range=all");
		expect(providers.providers.map(row => row.provider).sort()).toEqual(["anthropic", "factory-droid", "openrouter"]);
		expect(providers.providers.find(row => row.provider === "anthropic")).toMatchObject({
			totalRequests: 2,
			models: 1,
		});
	});

	it("filters dashboards, model aggregates, and request reads by route coherently with totals", async () => {
		await seedRoutes();
		const all = await api<DashboardStats>("/api/stats?range=all");
		const routes = ["direct", "bifrost→team-gateway", "bifrost"];
		const filtered = await Promise.all(
			routes.map(route => api<DashboardStats>(`/api/stats?range=all&${routeQuery(route)}`)),
		);
		expect(filtered.map(stats => stats.overall.totalRequests)).toEqual([2, 1, 1]);
		expect(filtered.reduce((sum, stats) => sum + stats.overall.totalRequests, 0)).toBe(all.overall.totalRequests);
		expect(filtered.reduce((sum, stats) => sum + stats.overall.totalCost, 0)).toBeCloseTo(all.overall.totalCost, 8);
		for (const stats of filtered) {
			expect(stats.byModel.reduce((sum, row) => sum + row.totalRequests, 0)).toBe(stats.overall.totalRequests);
			expect(stats.timeSeries.reduce((sum, point) => sum + point.requests, 0)).toBe(stats.overall.totalRequests);
		}
		expect(opus(filtered[0]!.byModel)).toMatchObject({ routes: ["direct"], totalRequests: 1, totalCost: 1 });
		expect(opus(filtered[1]!.byModel)).toMatchObject({
			routes: ["bifrost→team-gateway"],
			totalRequests: 1,
			totalCost: 2,
		});

		const combined = await api<DashboardStats>(`/api/stats?range=all&source=omp&${routeQuery("direct")}`);
		expect(combined.overall.totalRequests).toBe(2);
		expect(
			(await api<DashboardStats>(`/api/stats?range=all&source=gateway&${routeQuery("direct")}`)).overall
				.totalRequests,
		).toBe(0);

		const recent = await api<MessageStats[]>(`/api/stats/recent?limit=10&${routeQuery("bifrost")}`);
		expect(recent).toHaveLength(1);
		expect(recent[0]).toMatchObject({
			model: "gpt-6-luna",
			provider: "factory-droid",
			route: "bifrost",
			rawProvider: "bifrost",
			rawModel: "factory/gpt-6-luna",
			costUnpriced: true,
			costProvenance: "unpriced",
			pricingReason: UNPRICED_REASON,
		});
		const models = await api<ModelStats[]>(`/api/stats/models?range=all&${routeQuery("direct")}`);
		expect(models.map(row => row.model).sort()).toEqual(["claude-opus-5-5", "free-model"]);

		// ASCII hop separators normalize to the canonical stored `→` route.
		const ascii = await api<DashboardStats>(`/api/stats?range=all&${routeQuery("bifrost->team-gateway")}`);
		expect(ascii.overall).toEqual(filtered[1]!.overall);
	});

	it("enforces the route filter on request details and traces like the source filter", async () => {
		const { database } = await seedRoutes();
		const luna = database.query("SELECT id FROM messages WHERE entry_id = 'luna'").get() as { id: number };
		const outside = await handleApi(new Request(`http://stats.test/api/request/${luna.id}?${routeQuery("direct")}`));
		expect(outside.status).toBe(404);
		expect(await api<MessageStats>(`/api/request/${luna.id}?${routeQuery("bifrost")}`)).toMatchObject({
			route: "bifrost",
			costProvenance: "unpriced",
		});
		const trace = await handleApi(
			new Request(
				`http://stats.test/api/session/trace?file=${encodeURIComponent("/tmp/stats-routes-api/luna.jsonl")}&${routeQuery("direct")}`,
			),
		);
		expect(trace.status).toBe(404);
	});

	it("keeps route-matching indexed sessions when a newer unindexed root exists before the limit", async () => {
		const database = await initDb();
		const now = Date.now();
		const projectDir = path.join(getSessionsDir(), "-projects-routes");
		await fs.mkdir(projectDir, { recursive: true });
		const indexed = path.join(projectDir, "1700000000000_indexed.jsonl");
		const unindexed = path.join(projectDir, "1700000000001_unindexed.jsonl");
		const header = (id: string) =>
			`${JSON.stringify({ type: "session", version: 3, id, timestamp: new Date(now).toISOString(), cwd: "/projects/routes" })}\n`;
		await Bun.write(indexed, header("indexed"));
		await Bun.write(unindexed, header("unindexed"));
		// The unindexed root is the newest on disk, so without the route skip it would take the only slot.
		const old = new Date(now - 2 * HOUR_MS);
		await fs.utimes(indexed, old, old);
		insertMessageStats([
			{
				sessionFile: indexed,
				entryId: "indexed-session",
				folder: "/projects/routes",
				model: "claude-opus-5-5",
				provider: "anthropic",
				api: "anthropic-messages",
				timestamp: now - HOUR_MS,
				duration: 1000,
				ttft: 100,
				stopReason: "stop",
				errorMessage: null,
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
				},
				agentType: "main",
			},
		]);
		database.query("UPDATE messages SET source = 'omp', route = 'direct' WHERE entry_id = 'indexed-session'").run();
		await refreshRollups();

		const unfiltered = await api<SessionSummary[]>("/api/sessions?limit=1");
		expect(unfiltered.map(session => session.file)).toEqual([unindexed]);
		const routed = await api<SessionSummary[]>(`/api/sessions?limit=1&${routeQuery("direct")}`);
		expect(routed.map(session => session.file)).toEqual([indexed]);
		expect(routed[0]?.requests).toBe(1);
		expect(await api<SessionSummary[]>(`/api/sessions?limit=1&${routeQuery("bifrost")}`)).toEqual([]);
	});

	it("answers route-unattributed local dashboards as not applicable instead of unfiltered totals", async () => {
		await seedRoutes();
		const query = routeQuery("direct");
		const frustration = await api<FrustrationDashboardStats>(`/api/stats/frustration?range=all&${query}`);
		expect(frustration.overall.messages).toBe(0);
		expect(frustration.byModel).toEqual([]);
		expect(await api<unknown>(`/api/frustration/estimate?range=all&${query}`)).toEqual({
			available: false,
			reason: expect.stringContaining("route filter"),
		});
		const gain = await api<GainDashboardStats>(`/api/stats/gain?range=all&project=work&${query}`);
		expect(gain).toMatchObject({ overall: { savedTokens: 0 }, project: "work", projects: [] });
		expect(await api<ProviderWindowStats>(`/api/stats/provider-windows?range=all&${query}`)).toEqual({
			windowInsights: [],
			usageSeries: [],
		});
		const judge = await handleApi(
			new Request(`http://stats.test/api/frustration/judge?${query}`, {
				method: "POST",
				headers: { "X-Omp-Stats-Action": "1" },
			}),
		);
		expect(judge.status).toBe(400);
	});

	it("reports priced, free, and unpriced counts per source without presenting unknown spend as free", async () => {
		await seedRoutes();
		const sources = await api<SourcesStats>("/api/stats/sources?range=all");
		expect(sources.sources.find(row => row.source === "omp")).toMatchObject({
			totalRequests: 3,
			pricedRequests: 3,
			freeRequests: 1,
			unpricedRequests: 0,
			totalCost: 3,
		});
		expect(sources.sources.find(row => row.source === "gateway")).toMatchObject({
			totalRequests: 1,
			pricedRequests: 0,
			freeRequests: 0,
			unpricedRequests: 1,
			totalCost: 0,
		});
		const direct = await api<SourcesStats>(`/api/stats/sources?range=all&${routeQuery("direct")}`);
		expect(direct.sources.map(row => [row.source, row.totalRequests, row.unpricedRequests])).toEqual([
			["omp", 2, 0],
			["agentsview", 0, 0],
			["gateway", 0, 0],
		]);
	});

	it("breaks unpriced usage down by canonical identity, route, and reason under the same filters", async () => {
		await seedRoutes();
		const breakdown = await api<UnpricedModelStats[]>("/api/stats/unpriced-models?range=all");
		expect(breakdown).toEqual([
			{
				model: "gpt-6-luna",
				provider: "factory-droid",
				route: "bifrost",
				reason: UNPRICED_REASON,
				requests: 1,
				totalTokens: 400,
				lastTimestamp: expect.any(Number),
			},
		]);
		const sources = await api<SourcesStats>("/api/stats/sources?range=all");
		expect(breakdown.reduce((sum, row) => sum + row.requests, 0)).toBe(
			sources.sources.reduce((sum, row) => sum + row.unpricedRequests, 0),
		);
		expect(await api<UnpricedModelStats[]>(`/api/stats/unpriced-models?range=all&${routeQuery("direct")}`)).toEqual(
			[],
		);
		expect(await api<UnpricedModelStats[]>("/api/stats/unpriced-models?range=all&source=omp")).toEqual([]);
		expect(
			await api<UnpricedModelStats[]>(
				`/api/stats/unpriced-models?range=all&source=gateway&${routeQuery("bifrost")}`,
			),
		).toHaveLength(1);
	});

	it("prints priced and unpriced source counts and the unpriced breakdown in the summary", async () => {
		await seedRoutes();
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			await printStatsSummary();
			const output = log.mock.calls.map(call => call.join(" ")).join("\n");
			expect(output).toContain("3 priced (1 free) / 0 unpriced reqs");
			expect(output).toContain("0 priced / 1 unpriced reqs");
			expect(output).toContain("Unpriced Models (unknown spend, not free):");
			expect(output).toContain(`factory-droid/gpt-6-luna via bifrost: 1 reqs, 400 tokens — ${UNPRICED_REASON}`);
		} finally {
			log.mockRestore();
		}
	});

	it("filters the gateway view by the attributed canonical route", async () => {
		const { database, now } = await seedRoutes();
		const insert = database.query(`INSERT INTO gateway_requests
			(source_id, timestamp, object_type, route, prompt_tokens, total_tokens, ingested_at)
			VALUES (?, ?, 'chat.completion', ?, 10, 10, ?)`);
		insert.run("via-bifrost", now, "bifrost", now);
		insert.run("via-team-gateway", now, "bifrost→team-gateway", now);
		const bifrost = await api<GatewayStats>(`/api/stats/gateway?range=all&${routeQuery("bifrost")}`);
		expect(bifrost.totals.totalRequests).toBe(1);
		const all = await api<GatewayStats>("/api/stats/gateway?range=all");
		expect(all.totals.totalRequests).toBe(2);
	});

	it("rejects malformed route lists before executing stats queries", async () => {
		await initDb();
		for (const value of ["", "direct,", "a b", "x');--", "bifrost->", `${"a".repeat(201)}`]) {
			const response = await handleApi(
				new Request(`http://stats.test/api/stats/sources?route=${encodeURIComponent(value)}`),
			);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: expect.stringContaining("Invalid route filter") });
		}
	});
});
