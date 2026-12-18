import { Database } from "bun:sqlite";
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	closeDb,
	getRecentRequests,
	initDb,
	insertMessageStats,
	repriceRequestCosts,
	requestPricingChanged,
} from "@oh-my-pi/omp-stats/db";
import { getOverallStats, getRollupStatus, getStatsByProvider, refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStatsInput } from "@oh-my-pi/omp-stats/types";
import type { Usage } from "@oh-my-pi/pi-ai";
import * as catalog from "@oh-my-pi/pi-catalog/models";
import { getConfigRootDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { syncExternalSources } from "../src/sources/ingest";
import { ensureSourceSchema, registerLocalSession } from "../src/sources/schema";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const isolation = installStatsTestIsolation("@pi-stats-request-persistence-");
const AT = Date.parse("2026-10-25T12:00:00Z");
const NOW = AT + 3_600_000;
const reference = catalog
	.getBundledModels("openai")
	.find(
		model => model.id.startsWith("gpt-") && model.cost.input > 0 && model.cost.output > 0 && !model.cost.timeBased,
	);
if (!reference) throw new Error("Persistence tests require an exact priced OpenAI catalog model");
const referenceModel = reference;

function usage(): Usage {
	return {
		input: 1000,
		output: 500,
		cacheRead: 200,
		cacheWrite: 0,
		totalTokens: 1700,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function message(entryId: string, model = referenceModel.id): MessageStatsInput {
	return {
		sessionFile: "/request-persistence/native.jsonl",
		entryId,
		folder: "/request-persistence",
		provider: "bifrost",
		model: `team-gateway/openai/${model}`,
		api: "openai-responses",
		timestamp: AT,
		duration: 1000,
		ttft: null,
		stopReason: "stop",
		errorMessage: null,
		agentType: "main",
		usage: usage(),
	};
}

async function spool(source: "agentsview" | "bifrost", rows: unknown[]) {
	const temp = isolation.current();
	if (!temp) throw new Error("Persistence tests require isolated storage");
	const root = temp.join("sources");
	const directory = path.join(root, source);
	await fs.mkdir(directory, { recursive: true });
	await Bun.write(path.join(directory, "20261025.jsonl"), `${rows.map(row => JSON.stringify(row)).join("\n")}\n`);
	return root;
}

function agentsview(ordinal: number, model: string, overrides: Record<string, unknown> = {}) {
	return {
		session_id: "remote:request-persistence",
		ordinal,
		agent: "remote-app",
		provider: "openai",
		model,
		timestamp: AT,
		input_tokens: 1000,
		output_tokens: 500,
		cache_read_tokens: 200,
		cache_write_tokens: 0,
		total_tokens: 1700,
		cost: 0,
		...overrides,
	};
}

function gateway(model: string) {
	return {
		source_id: "request-persistence-wire",
		object_type: "chat_completion",
		provider: "team-gateway",
		model: `openai/${model}`,
		timestamp: AT,
		session_id: "gateway-only-request-persistence",
		prompt_tokens: 1200,
		completion_tokens: 500,
		cache_read_tokens: 200,
		cache_write_tokens: 0,
		total_tokens: 1700,
		cost: 0,
		status: "success",
	};
}

/** A pre-identity database, with existing source columns but no derived-pricing metadata. */
async function legacyDatabase() {
	await fs.mkdir(getConfigRootDir(), { recursive: true });
	const database = new Database(getStatsDbPath());
	database.run(`CREATE TABLE messages (
		id INTEGER PRIMARY KEY AUTOINCREMENT,
		session_file TEXT NOT NULL, entry_id TEXT NOT NULL, folder TEXT NOT NULL,
		model TEXT NOT NULL, provider TEXT NOT NULL, api TEXT NOT NULL,
		timestamp INTEGER NOT NULL, duration INTEGER, ttft INTEGER,
		stop_reason TEXT NOT NULL, error_message TEXT,
		input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
		cache_read_tokens INTEGER NOT NULL, cache_write_tokens INTEGER NOT NULL,
		total_tokens INTEGER NOT NULL, premium_requests REAL NOT NULL,
		cost_input REAL NOT NULL, cost_output REAL NOT NULL,
		cost_cache_read REAL NOT NULL, cost_cache_write REAL NOT NULL, cost_total REAL NOT NULL,
		cost_no_cache_input REAL, cost_unpriced INTEGER NOT NULL DEFAULT 0,
		agent_type TEXT NOT NULL DEFAULT 'main', service_tier TEXT,
		source TEXT NOT NULL DEFAULT 'omp', estimated INTEGER NOT NULL DEFAULT 0,
		tokens_known INTEGER NOT NULL DEFAULT 1, is_model_usage INTEGER NOT NULL DEFAULT 0,
		tokens_from_gateway INTEGER NOT NULL DEFAULT 0, gateway_status TEXT,
		UNIQUE(session_file, entry_id)
	)`);
	const insert = database.query(`INSERT INTO messages (
		session_file, entry_id, folder, provider, model, api, timestamp, stop_reason,
		input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
		premium_requests, cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total, source
	) VALUES (?, ?, '/legacy', ?, ?, 'openai-responses', ?, 'stop', 1000, 500, 200, 0, 1700,
		0, ?, 0, 0, 0, ?, ?)`);
	insert.run("/legacy/native.jsonl", "native", "bifrost", `team-gateway/openai/${referenceModel.id}`, AT, 0, 0, "omp");
	insert.run("agentsview:legacy", "external", "bifrost", `factory/${referenceModel.id}`, AT, 0, 0, "agentsview");
	insert.run("bifrost:legacy", "wire", "team-gateway", `openai/${referenceModel.id}`, AT, 0, 0, "gateway");
	insert.run("/legacy/native.jsonl", "charged", "Drex", "unlisted-producer", AT, 2.5, 2.5, "omp");
	insert.run("agentsview:legacy", "unknown", "ExperientalLabs", "unlisted-model", AT, 0, 0, "agentsview");
	database.run(`CREATE TABLE gateway_requests (
		source_id TEXT PRIMARY KEY, timestamp INTEGER NOT NULL, object_type TEXT NOT NULL,
		request_class TEXT NOT NULL DEFAULT 'unknown', provider TEXT, model TEXT,
		virtual_key_name TEXT, user_agent TEXT, app TEXT, session_id TEXT,
		prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER,
		cache_read_tokens INTEGER, cache_write_tokens INTEGER, cost REAL,
		latency REAL, upstream_latency REAL, status TEXT,
		accounting_status TEXT NOT NULL DEFAULT 'pending', stop_reason TEXT, error_details TEXT,
		number_of_retries INTEGER, fallback_index INTEGER,
		linked_message_id INTEGER, promoted_message_id INTEGER,
		needs_reconcile INTEGER NOT NULL DEFAULT 1, ingested_at INTEGER NOT NULL
	)`);
	database
		.query(`INSERT INTO gateway_requests (
		source_id, timestamp, object_type, request_class, provider, model,
		prompt_tokens, completion_tokens, total_tokens, cache_read_tokens, cache_write_tokens,
		cost, status, accounting_status, promoted_message_id, needs_reconcile, ingested_at
	) VALUES ('legacy', ?, 'chat_completion', 'chat', 'team-gateway', ?, 1200, 500, 1700, 200, 0, 0,
		'success', 'gateway', (SELECT id FROM messages WHERE entry_id = 'wire'), 0, ?)`)
		.run(AT, `openai/${referenceModel.id}`, AT);
	database.close();
}

describe("canonical request persistence", () => {
	it("additively migrates all sources and reopens without duplicate rows, prices or rollup deltas", async () => {
		await legacyDatabase();
		const database = await initDb();
		// Opening writes no prices; the pricing fingerprint is unset, so the first
		// sync reprices every stored request.
		expect(requestPricingChanged(database)).toBe(true);
		expect(await repriceRequestCosts(database)).toBeGreaterThan(0);
		const rows = getRecentRequests(10);
		expect(rows).toHaveLength(5);
		expect(rows.find(row => row.entryId === "native")).toMatchObject({
			provider: "openai",
			model: referenceModel.id,
			route: "bifrost→team-gateway",
			rawProvider: "bifrost",
			rawModel: `team-gateway/openai/${referenceModel.id}`,
			costProvenance: "catalog-public",
		});
		expect(rows.find(row => row.entryId === "external")).toMatchObject({
			provider: "factory-droid",
			model: referenceModel.id,
			route: "bifrost",
			costProvenance: "catalog-public",
		});
		expect(rows.find(row => row.entryId === "wire")).toMatchObject({
			provider: "openai",
			model: referenceModel.id,
			route: "bifrost→team-gateway",
			costProvenance: "catalog-public",
		});
		expect(
			database
				.query(`SELECT provider, model, route, raw_provider, raw_model, source_cost, cost_provenance
			FROM gateway_requests WHERE source_id = 'legacy'`)
				.get(),
		).toEqual({
			provider: "openai",
			model: referenceModel.id,
			route: "bifrost→team-gateway",
			raw_provider: "team-gateway",
			raw_model: `openai/${referenceModel.id}`,
			source_cost: '{"total":0}',
			cost_provenance: "catalog-public",
		});
		expect(rows.find(row => row.entryId === "charged")).toMatchObject({
			provider: "Drex",
			route: "direct",
			costProvenance: "source",
			usage: { cost: { total: 2.5 } },
		});
		expect(rows.find(row => row.entryId === "unknown")).toMatchObject({
			provider: "ExperientalLabs",
			costProvenance: "unpriced",
			costUnpriced: true,
		});
		const priced = catalog.calculateUsageCost(referenceModel.cost, usage(), AT);
		const total = 3 * priced.total + 2.5;
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 5, unpricedRequests: 1 });
		expect(getOverallStats(null).totalCost).toBeCloseTo(total, 10);
		await refreshRollups();
		expect(getRollupStatus().dirtyHours).toBe(0);
		expect(await repriceRequestCosts(database)).toBe(0);
		const ids = rows.map(row => row.id).sort();
		closeDb();
		const reopened = await initDb();
		ensureSourceSchema(reopened);
		expect(await repriceRequestCosts(reopened)).toBe(0);
		expect(
			getRecentRequests(10)
				.map(row => row.id)
				.sort(),
		).toEqual(ids);
		expect(getOverallStats(null).totalCost).toBeCloseTo(total, 10);
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("reprices newly available exact catalog rows without freezing estimates as source charges", async () => {
		const database = await initDb();
		const pendingId = "newly-priced-request-persistence-model";
		const originalLookup = catalog.getBundledModel;
		let available = false;
		let multiplier = 1;
		const lookup = spyOn(catalog, "getBundledModel").mockImplementation((provider, model) => {
			if (provider === "openai" && model === pendingId) {
				return available
					? {
							...referenceModel,
							id: pendingId,
							cost: {
								...referenceModel.cost,
								input: referenceModel.cost.input * multiplier,
								output: referenceModel.cost.output * multiplier,
								cacheRead: referenceModel.cost.cacheRead * multiplier,
								cacheWrite: referenceModel.cost.cacheWrite * multiplier,
							},
						}
					: undefined;
			}
			return originalLookup(provider, model);
		});
		try {
			insertMessageStats([message("catalog-native", pendingId)]);
			const charged = message("source-native", pendingId);
			charged.usage.cost = { input: 7, output: 0, cacheRead: 0, cacheWrite: 0, total: 7 };
			insertMessageStats([charged]);
			await spool("agentsview", [
				agentsview(0, pendingId),
				agentsview(1, pendingId, { input_tokens: null, output_tokens: null, total_tokens: null, cost: null }),
			]);
			const directory = await spool("bifrost", [gateway(pendingId)]);
			await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" });
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 5, totalCost: 7, unpricedRequests: 4 });
			const ids = getRecentRequests(10)
				.map(row => row.id)
				.sort();
			available = true;
			expect(await repriceRequestCosts(database)).toBeGreaterThan(0);
			const priced = catalog.calculateUsageCost(referenceModel.cost, usage(), AT);
			expect(getOverallStats(null)).toMatchObject({ totalRequests: 5, unpricedRequests: 1 });
			expect(getOverallStats(null).totalCost).toBeCloseTo(7 + 3 * priced.total, 10);
			expect(getStatsByProvider(null).map(row => row.provider)).not.toContain("bifrost");
			await refreshRollups();
			expect(getRollupStatus().dirtyHours).toBe(0);
			multiplier = 2;
			expect(await repriceRequestCosts(database)).toBeGreaterThan(0);
			expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
			expect(getOverallStats(null).totalCost).toBeCloseTo(7 + 6 * priced.total, 10);
			expect(getRecentRequests(10).find(row => row.entryId === "source-native")).toMatchObject({
				costProvenance: "source",
				usage: { cost: { input: 7, total: 7 } },
			});
			expect(
				database.query("SELECT DISTINCT source_cost FROM messages WHERE cost_provenance = 'catalog-public'").all(),
			).toEqual(expect.arrayContaining([{ source_cost: '{"total":0}' }]));
			expect(
				database
					.query(`SELECT provider, model, route, raw_provider, raw_model, source_cost, cost_provenance, cost
				FROM gateway_requests WHERE source_id = 'request-persistence-wire'`)
					.get(),
			).toEqual({
				provider: "openai",
				model: pendingId,
				route: "bifrost→team-gateway",
				raw_provider: "team-gateway",
				raw_model: `openai/${pendingId}`,
				source_cost: '{"total":0}',
				cost_provenance: "catalog-public",
				cost: 2 * priced.total,
			});
			await refreshRollups();
			expect(await repriceRequestCosts(database)).toBe(0);
			expect(
				await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" }),
			).toMatchObject({ agentsview: 0, gateway: 0, linked: 0, promoted: 0, removed: 0 });
			expect(await repriceRequestCosts(database)).toBe(0);
			expect(
				getRecentRequests(10)
					.map(row => row.id)
					.sort(),
			).toEqual(ids);
			expect(getRollupStatus().dirtyHours).toBe(0);
		} finally {
			lookup.mockRestore();
		}
	});

	it("updates canonical identities and source charges in same-ID transcript and external upserts", async () => {
		const database = await initDb();
		const native = message("same-native");
		expect(insertMessageStats([native])).toBe(1);
		const nativeId = getRecentRequests(1)[0]?.id;
		const direct = {
			...native,
			provider: "Drex",
			model: "answered-native",
			usage: { ...usage(), cost: { total: 1.25 } },
		};
		expect(insertMessageStats([direct])).toBe(1);
		expect(insertMessageStats([direct])).toBe(0);
		expect(getRecentRequests(1)[0]).toMatchObject({
			id: nativeId,
			provider: "Drex",
			model: "answered-native",
			route: "direct",
			rawProvider: "Drex",
			rawModel: "answered-native",
			costProvenance: "source",
			usage: { cost: { total: 1.25 } },
		});
		const directory = await spool("agentsview", [agentsview(0, referenceModel.id)]);
		await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" });
		const externalId = getRecentRequests(10).find(row => row.source === "agentsview")?.id;
		await spool("agentsview", [agentsview(0, `openai/${referenceModel.id}`, { provider: "factory", cost: 0.75 })]);
		await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" });
		expect(getRecentRequests(10).find(row => row.source === "agentsview")).toMatchObject({
			id: externalId,
			provider: "factory-droid",
			model: referenceModel.id,
			route: "direct",
			rawProvider: "factory",
			rawModel: `openai/${referenceModel.id}`,
			costProvenance: "source",
			usage: { cost: { total: 0.75 } },
		});
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 2, totalCost: 2, unpricedRequests: 0 });
		await refreshRollups();
		expect(await repriceRequestCosts(database)).toBe(0);
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("preserves native exact-link ownership while repricing dirties the ordinary rollups", async () => {
		const database = await initDb();
		const scope = "11111111-1111-4111-8111-111111111111";
		const native = message("linked-native");
		native.model = "opaque-native-answer";
		native.api = "typesafe";
		native.isModelUsage = true;
		native.usage.cost = { total: 0.125 };
		registerLocalSession(database, native.sessionFile, scope);
		insertMessageStats([native]);
		const directory = await spool("bifrost", [
			{
				...gateway("drex-latest"),
				provider: "Drex",
				model: "drex-latest",
				object_type: "decisions",
				session_id: scope,
				cost: 0.5,
			},
		]);
		await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" });
		expect(getRecentRequests(10)).toHaveLength(1);
		expect(getRecentRequests(1)[0]).toMatchObject({
			provider: "Drex",
			model: "opaque-native-answer",
			rawProvider: "bifrost",
			route: "bifrost",
			costProvenance: "source",
			usage: { cost: { total: 0.125 } },
		});
		const owners = () =>
			database
				.query(`SELECT linked_message_id, promoted_message_id,
			accounting_status, needs_reconcile FROM gateway_requests`)
				.all();
		const before = owners();
		const canonical = getRecentRequests(1)[0];
		await refreshRollups();
		database.run("UPDATE messages SET pricing_reason = 'stale-reason'");
		expect(await repriceRequestCosts(database)).toBeGreaterThan(0);
		expect(getRecentRequests(1)[0]).toEqual(canonical);
		expect(owners()).toEqual(before);
		expect(getRollupStatus().dirtyHours).toBeGreaterThan(0);
		expect(getOverallStats(null)).toMatchObject({ totalRequests: 1, totalCost: 0.125 });
		await refreshRollups();
		expect(await repriceRequestCosts(database)).toBe(0);
		expect(await syncExternalSources(database, { directory, now: NOW, journaledGatewayClients: "" })).toMatchObject({
			agentsview: 0,
			gateway: 0,
			linked: 0,
			promoted: 0,
			removed: 0,
		});
		expect(owners()).toEqual(before);
		expect(getRollupStatus().dirtyHours).toBe(0);
	});

	it("preserves orchestration and cache-lifetime pricing inputs across reopening and repricing", async () => {
		const database = await initDb();
		const native = message("orchestration");
		native.usage = {
			...usage(),
			cacheWrite: 100,
			orchestration: { input: 1200, output: 100, cacheRead: 300 },
			cttl: { ephemeral5m: 40, ephemeral1h: 60 },
			totalTokens: 3400,
		};
		insertMessageStats([native]);
		const before = getRecentRequests(1)[0];
		expect(before?.usage.orchestration).toEqual(native.usage.orchestration);
		expect(before?.usage.cttl).toEqual(native.usage.cttl);
		expect(database.query("SELECT pricing_usage FROM messages").get()).toEqual({
			pricing_usage: JSON.stringify({ orchestration: native.usage.orchestration, cttl: native.usage.cttl }),
		});
		closeDb();
		const reopened = await initDb();
		expect(await repriceRequestCosts(reopened)).toBe(0);
		expect(getRecentRequests(1)[0]).toEqual(before);
	});

	it("reprices in bounded transactions that let other writers and the event loop in", async () => {
		const database = await initDb();
		insertMessageStats(Array.from({ length: 3000 }, (_, index) => message(`bulk-${index}`)));
		const writer = new Database(getStatsDbPath());
		writer.run("PRAGMA busy_timeout = 0");
		const turn = (): Promise<void> => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setImmediate(resolve);
			return promise;
		};
		try {
			let done = false;
			const pass = (async () => {
				const changed = await repriceRequestCosts(database);
				done = true;
				return changed;
			})();
			// Every turn of the event loop while the pass runs tries one write from
			// another connection without waiting: it lands only between chunks.
			let landed = 0;
			let longestTurn = 0;
			let last = performance.now();
			while (!done) {
				try {
					writer
						.query("INSERT OR REPLACE INTO meta (key, value) VALUES ('reprice-chunks', ?)")
						.run(String(landed));
					landed++;
				} catch (error) {
					expect(String(error)).toContain("locked");
				}
				await turn();
				const now = performance.now();
				longestTurn = Math.max(longestTurn, now - last);
				last = now;
			}
			await pass;
			// One whole-history transaction admits a write only after it ends.
			expect(landed).toBeGreaterThan(1);
			expect(longestTurn).toBeLessThan(250);
			expect(await repriceRequestCosts(database)).toBe(0);
		} finally {
			writer.close();
		}
	});
});
