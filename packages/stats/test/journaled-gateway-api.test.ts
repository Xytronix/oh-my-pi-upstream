import type { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { initDb, insertMessageStats } from "../src/db";
import { refreshRollups } from "../src/rollup";
import { handleApi } from "../src/server";
import type {
	GatewayStats,
	SourcesStats,
	StatsSource,
	UnifiedDashboardStats,
	UnjournaledGatewayTotals,
} from "../src/shared-types";
import { reconcileExternalSources } from "../src/sources/reconcile";
import type { MessageStats } from "../src/types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-journaled-gateway-api-");

const HOUR_MS = 60 * 60 * 1000;

interface GatewayFixture {
	id: string;
	timestamp: number;
	accountingStatus: "linked" | "gateway" | "pending" | "unjournaled";
	status: string;
	requestClass?: string;
	objectType?: string;
	app: string;
	virtualKey: string;
	provider: string;
	model: string;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	tokens?: number;
	cost?: number;
	linkedId?: number;
	promotedId?: number;
}

function insertGatewayFixtures(database: Database, fixtures: GatewayFixture[]): void {
	const insert = database.query(`INSERT INTO gateway_requests
		(source_id, timestamp, object_type, request_class, accounting_status, status, app, user_agent, virtual_key_name,
		provider, model, prompt_tokens, completion_tokens, cache_read_tokens, cache_write_tokens,
		total_tokens, cost, linked_message_id, promoted_message_id, ingested_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
	for (const fixture of fixtures) {
		insert.run(
			fixture.id,
			fixture.timestamp,
			fixture.objectType ?? "chat_completion",
			fixture.requestClass ?? "chat",
			fixture.accountingStatus,
			fixture.status,
			fixture.app,
			`${fixture.app}/test`,
			fixture.virtualKey,
			fixture.provider,
			fixture.model,
			fixture.input ?? null,
			fixture.output ?? null,
			fixture.cacheRead ?? null,
			fixture.cacheWrite ?? null,
			fixture.tokens ?? null,
			fixture.cost ?? null,
			fixture.linkedId ?? null,
			fixture.promotedId ?? null,
			Date.now(),
		);
	}
}

async function api<T>(route: string): Promise<T> {
	const response = await handleApi(new Request(`http://stats.test${route}`));
	expect(response.status).toBe(200);
	return response.json() as Promise<T>;
}

async function seedReporting() {
	const database = await initDb();
	const now = Date.now() - 60_000;
	const canonical: { source: StatsSource; input: number; key: string }[] = [
		{ source: "omp", input: 100, key: "OMP" },
		{ source: "agentsview", input: 200, key: "AgentsView" },
		{ source: "gateway", input: 300, key: "Client" },
	];
	const messages: MessageStats[] = canonical.map(fixture => ({
		sessionFile: `/tmp/stats-journaled-gateway-api/${fixture.source}.jsonl`,
		entryId: fixture.source,
		folder: `/projects/${fixture.source}`,
		model: `model-${fixture.source}`,
		provider: `provider-${fixture.source}`,
		api: "openai-completions",
		timestamp: now,
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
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
	const gateways: GatewayFixture[] = [];
	for (const fixture of canonical) {
		database
			.query("UPDATE messages SET source = ?, estimated = ? WHERE entry_id = ?")
			.run(fixture.source, fixture.source === "omp" ? 0 : 1, fixture.source);
		const row = database.query("SELECT id FROM messages WHERE entry_id = ?").get(fixture.source) as {
			id: number;
		} | null;
		if (!row) throw new Error(`Missing canonical fixture ${fixture.source}`);
		gateways.push({
			id: `canonical-${fixture.source}`,
			timestamp: now,
			accountingStatus: fixture.source === "gateway" ? "gateway" : "linked",
			status: "success",
			app: fixture.source,
			virtualKey: fixture.key,
			provider: `provider-${fixture.source}`,
			model: `model-${fixture.source}`,
			input: fixture.input + fixture.input / 10,
			output: fixture.input / 5,
			cacheRead: fixture.input / 10,
			cacheWrite: 0,
			tokens: fixture.input * 1.3,
			cost: fixture.input / 100,
			...(fixture.source === "gateway" ? { promotedId: row.id } : { linkedId: row.id }),
		});
	}
	gateways.push(
		{
			id: "pending-client",
			timestamp: now,
			accountingStatus: "pending",
			status: "success",
			app: "gateway",
			virtualKey: "Client",
			provider: "provider-gateway",
			model: "model-gateway",
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			tokens: 11,
			cost: 4,
		},
		{
			id: "excluded-measured",
			timestamp: now,
			accountingStatus: "unjournaled",
			status: "success",
			app: "omp",
			virtualKey: "OMP",
			provider: "provider-omp",
			model: "model-omp",
			input: 5000,
			output: 500,
			cacheRead: 0,
			cacheWrite: 0,
			tokens: 5500,
			cost: 5,
		},
		{
			id: "excluded-unknown",
			timestamp: now,
			accountingStatus: "unjournaled",
			status: "error",
			requestClass: "unknown",
			objectType: "unrecognized_inference",
			app: "omp",
			virtualKey: "Example Laptop",
			provider: "provider-unknown",
			model: "model-unknown",
		},
		{
			id: "excluded-old",
			timestamp: now - 48 * HOUR_MS,
			accountingStatus: "unjournaled",
			status: "success",
			app: "omp",
			virtualKey: "OMP",
			provider: "provider-omp",
			model: "model-omp",
			input: 20,
			output: 2,
			cacheRead: 0,
			cacheWrite: 0,
			tokens: 22,
			cost: 9,
		},
	);
	insertGatewayFixtures(database, gateways);
}

const dayExcluded: UnjournaledGatewayTotals = {
	additive: false,
	totalRequests: 2,
	totalInputTokens: 5000,
	totalOutputTokens: 500,
	totalCacheReadTokens: 0,
	totalCacheWriteTokens: 0,
	totalTokens: 5500,
	totalCost: 5,
	unknownTokenRequests: 1,
	unpricedRequests: 1,
};

const emptyExcluded: UnjournaledGatewayTotals = {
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
};

describe("journaled gateway reporting", () => {
	it("retains all gateway facts and reports exclusions in totals and every grouping without rewriting upstream status", async () => {
		await seedReporting();
		const gateway = await api<GatewayStats>("/api/stats/gateway?range=24h");
		expect(gateway.additive).toBe(false);
		expect(gateway.totals).toMatchObject({
			totalRequests: 6,
			totalTokens: 6291,
			totalCost: 15,
			linkedRequests: 2,
			gatewayOnlyRequests: 1,
			pendingRequests: 1,
			linkedCost: 3,
			gatewayOnlyCost: 3,
			pendingCost: 4,
			unjournaledRequests: 2,
			unknownTokenRequests: 1,
			unjournaledGateway: dayExcluded,
		});
		for (const groups of [
			gateway.byClient,
			gateway.byVirtualKey,
			gateway.byProvider,
			gateway.byModel,
			gateway.byStatus,
			gateway.byRequestClass,
			gateway.byOutcome,
		]) {
			expect(groups.reduce((sum, group) => sum + group.totalRequests, 0)).toBe(6);
			expect(groups.reduce((sum, group) => sum + group.unjournaledRequests, 0)).toBe(2);
			expect(groups.reduce((sum, group) => sum + group.unjournaledGateway.totalRequests, 0)).toBe(2);
			expect(groups.reduce((sum, group) => sum + (group.unjournaledGateway.totalTokens ?? 0), 0)).toBe(5500);
			expect(groups.reduce((sum, group) => sum + (group.unjournaledGateway.totalCost ?? 0), 0)).toBe(5);
		}
		expect(gateway.byVirtualKey.find(group => group.virtualKeyName === "OMP")).toMatchObject({
			totalRequests: 2,
			linkedRequests: 1,
			pendingRequests: 0,
			unjournaledRequests: 1,
			unjournaledGateway: { totalRequests: 1, totalTokens: 5500, totalCost: 5 },
		});
		expect(gateway.byVirtualKey.find(group => group.virtualKeyName === "Client")?.unjournaledGateway).toEqual(
			emptyExcluded,
		);
		expect(gateway.byStatus.map(group => group.status).sort()).toEqual(["error", "success"]);
		expect(gateway.byStatus.find(group => group.status === "error")).toMatchObject({
			totalRequests: 1,
			pendingRequests: 0,
			unjournaledRequests: 1,
			unjournaledGateway: {
				...emptyExcluded,
				totalRequests: 1,
				unknownTokenRequests: 1,
				unpricedRequests: 1,
			},
		});
	});

	it("reports gateway success separately from linked journal errors and aborts without changing canonical usage", async () => {
		await seedReporting();
		const database = await initDb();
		// Later journal updates replay reconciliation, so retain the actual promotion identity.
		database
			.query(`UPDATE messages SET session_file = 'bifrost:canonical-gateway', entry_id = 'canonical-gateway'
				WHERE source = 'gateway'`)
			.run();
		database
			.query(`UPDATE messages SET
				stop_reason = CASE WHEN source = 'agentsview' THEN 'aborted' ELSE 'error' END,
				api = CASE WHEN source = 'gateway' THEN api ELSE 'typesafe' END,
				provider = CASE WHEN source = 'gateway' THEN provider ELSE 'Drex' END,
				model = CASE WHEN source = 'gateway' THEN model ELSE 'drex-v1.5' END,
				is_model_usage = CASE WHEN source = 'gateway' THEN is_model_usage ELSE 1 END,
				timestamp = CASE WHEN source = 'gateway' THEN timestamp - ? ELSE timestamp END`)
			.run(HOUR_MS);
		database
			.query(`INSERT INTO source_sessions
				(session_file, session_id, agent, machine, ingested_at)
				SELECT session_file, 'native-outcomes-mac', 'omp', 'Mac', timestamp
				FROM messages WHERE source = 'agentsview'`)
			.run();
		database
			.query(`UPDATE gateway_requests SET object_type = 'decisions', request_class = 'native-judge',
				provider = 'Drex', model = 'drex-latest',
				virtual_key_name = CASE WHEN source_id = 'canonical-omp' THEN 'OMP' ELSE 'Example Laptop' END,
				linked_message_id = NULL, accounting_status = 'pending', needs_reconcile = 1
				WHERE source_id IN ('canonical-omp', 'canonical-agentsview')`)
			.run();
		database
			.query(`UPDATE gateway_requests SET
				timestamp = (SELECT timestamp FROM messages WHERE id = gateway_requests.promoted_message_id),
				needs_reconcile = 0 WHERE promoted_message_id IS NOT NULL`)
			.run();
		reconcileExternalSources(database, { journaledGatewayClients: "OMP,Example Laptop" });
		expect(
			database
				.query(`SELECT COUNT(*) AS count FROM native_zero_usage_pairs
					WHERE scope_kind = 'client' AND usage_source = 'local'`)
				.get(),
		).toEqual({ count: 2 });
		await refreshRollups();

		const gateway = await api<GatewayStats>("/api/stats/gateway?range=24h");
		expect(gateway.totals).toMatchObject({
			totalRequests: 6,
			totalCost: 15,
			linkedRequests: 2,
			clientSideFailureAfterGatewaySuccessRequests: 2,
		});
		expect(gateway.byOutcome).toHaveLength(4);
		expect(
			gateway.byOutcome.find(group => group.gatewayStatus === "success" && group.localStopReason === "error"),
		).toMatchObject({
			totalRequests: 1,
			totalCost: 1,
			linkedRequests: 1,
			clientSideFailureAfterGatewaySuccessRequests: 1,
		});
		expect(
			gateway.byOutcome.find(group => group.gatewayStatus === "success" && group.localStopReason === "aborted"),
		).toMatchObject({
			totalRequests: 1,
			totalCost: 2,
			linkedRequests: 1,
			clientSideFailureAfterGatewaySuccessRequests: 1,
		});
		expect(
			gateway.byOutcome.find(group => group.gatewayStatus === "success" && group.localStopReason === null),
		).toMatchObject({
			totalRequests: 3,
			totalCost: 12,
			linkedRequests: 0,
			gatewayOnlyRequests: 1,
			pendingRequests: 1,
			unjournaledRequests: 1,
			clientSideFailureAfterGatewaySuccessRequests: 0,
		});
		expect(
			gateway.byOutcome.find(group => group.gatewayStatus === "error" && group.localStopReason === null),
		).toMatchObject({
			totalRequests: 1,
			totalCost: null,
			unjournaledRequests: 1,
			clientSideFailureAfterGatewaySuccessRequests: 0,
		});
		expect(gateway.byRequestClass.find(group => group.requestClass === "native-judge")).toMatchObject({
			totalRequests: 2,
			clientSideFailureAfterGatewaySuccessRequests: 2,
		});
		expect(gateway.byStatus.find(group => group.status === "success")).toMatchObject({
			totalRequests: 5,
			clientSideFailureAfterGatewaySuccessRequests: 2,
		});
		for (const [source, failures] of [
			["omp", 1],
			["agentsview", 1],
			["gateway", 0],
		] as const) {
			const selected = await api<GatewayStats>(`/api/stats/gateway?range=24h&source=${source}`);
			expect(selected.totals.clientSideFailureAfterGatewaySuccessRequests).toBe(failures);
		}
		const sources = await api<SourcesStats>("/api/stats/sources?range=24h");
		expect(sources.sources.reduce((sum, source) => sum + source.totalRequests, 0)).toBe(3);
		expect(sources.sources.reduce((sum, source) => sum + source.totalCost, 0)).toBe(6);
		expect(sources.sources.reduce((sum, source) => sum + source.totalTokens, 0)).toBe(780);
		expect(sources.unjournaledGateway).toEqual(dayExcluded);
		const dashboard = await api<UnifiedDashboardStats>("/api/stats?range=24h");
		expect(dashboard.overall).toMatchObject({ totalRequests: 3, totalCost: 6 });

		database.query("UPDATE gateway_requests SET status = 'error' WHERE source_id = 'canonical-omp'").run();
		reconcileExternalSources(database, { journaledGatewayClients: "OMP,Example Laptop" });
		const wireError = await api<GatewayStats>("/api/stats/gateway?range=24h");
		expect(wireError.totals.clientSideFailureAfterGatewaySuccessRequests).toBe(1);
		expect(
			wireError.byOutcome.find(group => group.gatewayStatus === "error" && group.localStopReason === "error"),
		).toMatchObject({ totalRequests: 1, clientSideFailureAfterGatewaySuccessRequests: 0 });
		const historicalTimestamp = Date.now() - 48 * HOUR_MS;
		database.query("UPDATE messages SET timestamp = ? WHERE entry_id = 'agentsview'").run(historicalTimestamp);
		database
			.query("UPDATE gateway_requests SET timestamp = ? WHERE source_id = 'canonical-agentsview'")
			.run(historicalTimestamp);
		reconcileExternalSources(database, { journaledGatewayClients: "OMP,Example Laptop" });
		expect(
			(await api<GatewayStats>("/api/stats/gateway?range=24h")).totals.clientSideFailureAfterGatewaySuccessRequests,
		).toBe(0);
		expect(
			(await api<GatewayStats>("/api/stats/gateway?range=all")).totals.clientSideFailureAfterGatewaySuccessRequests,
		).toBe(1);
	});

	it("keeps excluded count, tokens and spend outside canonical sources and dashboard totals", async () => {
		await seedReporting();
		await refreshRollups();
		const sources = await api<SourcesStats>("/api/stats/sources?range=24h");
		expect(
			sources.sources.map(source => [source.source, source.totalRequests, source.totalTokens, source.totalCost]),
		).toEqual([
			["omp", 1, 130, 1],
			["agentsview", 1, 260, 2],
			["gateway", 1, 390, 3],
		]);
		expect(sources.unjournaledGateway).toEqual(dayExcluded);
		const dashboard = await api<UnifiedDashboardStats>("/api/stats?range=24h");
		expect(dashboard.sources).toEqual(sources.sources);
		expect(dashboard.unjournaledGateway).toEqual(dayExcluded);
		expect(dashboard.overall).toMatchObject({
			totalRequests: 3,
			totalInputTokens: 600,
			totalOutputTokens: 120,
			totalCacheReadTokens: 60,
			totalCost: 6,
		});
		expect(dashboard.timeSeries.reduce((sum, point) => sum + point.requests, 0)).toBe(3);
	});

	it("counts native decisions and non-chat inference while excluding potentially journaled chat by request class", async () => {
		const database = await initDb();
		const now = Date.now();
		const countable = [
			{ requestClass: "native-judge", objectType: "decisions" },
			{ requestClass: "embedding", objectType: "embedding" },
			{ requestClass: "rerank", objectType: "rerank" },
			{ requestClass: "speech", objectType: "speech" },
			{ requestClass: "transcription", objectType: "transcription" },
			{ requestClass: "image", objectType: "image_generation" },
			{ requestClass: "video", objectType: "video_generation" },
			{ requestClass: "ocr", objectType: "ocr" },
		];
		const guarded = [
			{ requestClass: "chat", objectType: "chat_completion" },
			{ requestClass: "responses", objectType: "responses" },
			{ requestClass: "unknown", objectType: "opaque_inference" },
		];
		insertGatewayFixtures(
			database,
			[...countable, ...guarded].map((fixture, index) => ({
				...fixture,
				id: fixture.requestClass,
				timestamp: now - HOUR_MS,
				accountingStatus: "pending" as const,
				status: "success",
				app: "omp",
				virtualKey: "OMP",
				provider: "fixture-provider",
				model: `fixture-${fixture.requestClass}`,
				input: 10,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				tokens: 11,
				cost: index < countable.length ? index + 1 : 100,
			})),
		);
		reconcileExternalSources(database, { now, journaledGatewayClients: "OMP" });
		await refreshRollups();
		const gateway = await api<GatewayStats>("/api/stats/gateway?range=all&source=gateway");
		const sources = await api<SourcesStats>("/api/stats/sources?range=all&source=gateway");
		expect(gateway.totals).toMatchObject({
			totalRequests: 11,
			totalCost: 336,
			linkedRequests: 0,
			linkedCost: null,
			gatewayOnlyRequests: 8,
			gatewayOnlyCost: 36,
			pendingRequests: 0,
			pendingCost: null,
			unjournaledRequests: 3,
			unjournaledGateway: { totalRequests: 3, totalTokens: 33, totalCost: 300 },
		});
		expect(gateway.byRequestClass).toHaveLength(11);
		for (const [index, fixture] of countable.entries()) {
			expect(gateway.byRequestClass.find(group => group.requestClass === fixture.requestClass)).toMatchObject({
				totalRequests: 1,
				gatewayOnlyRequests: 1,
				gatewayOnlyCost: index + 1,
				unjournaledRequests: 0,
				unjournaledGateway: emptyExcluded,
			});
		}
		for (const fixture of guarded) {
			expect(gateway.byRequestClass.find(group => group.requestClass === fixture.requestClass)).toMatchObject({
				totalRequests: 1,
				gatewayOnlyRequests: 0,
				gatewayOnlyCost: null,
				unjournaledRequests: 1,
				unjournaledGateway: { totalRequests: 1, totalTokens: 11, totalCost: 100 },
			});
		}
		expect(sources.sources).toMatchObject([{ source: "gateway", totalRequests: 8, totalTokens: 88, totalCost: 36 }]);
		expect(sources.unjournaledGateway).toEqual(gateway.totals.unjournaledGateway);
		const dashboard = await api<UnifiedDashboardStats>("/api/stats?range=all&source=gateway");
		expect(dashboard.overall).toMatchObject({ totalRequests: 8, totalCost: 36 });
	});

	it("attributes unmatched exclusions to gateway and applies the same source and time filters to both endpoints", async () => {
		await seedReporting();
		const selections = [
			{ source: "omp", observations: 1, canonical: 1, excluded: 0 },
			{ source: "agentsview", observations: 1, canonical: 1, excluded: 0 },
			{ source: "gateway", observations: 4, canonical: 1, excluded: 2 },
			{ source: "omp,agentsview", observations: 2, canonical: 2, excluded: 0 },
			{ source: "omp,gateway", observations: 5, canonical: 2, excluded: 2 },
		];
		await Promise.all(
			selections.map(async selection => {
				const [gateway, sources] = await Promise.all([
					api<GatewayStats>(`/api/stats/gateway?range=24h&source=${selection.source}`),
					api<SourcesStats>(`/api/stats/sources?range=24h&source=${selection.source}`),
				]);
				expect(gateway.totals.totalRequests).toBe(selection.observations);
				expect(gateway.totals.unjournaledRequests).toBe(selection.excluded);
				expect(gateway.totals.unjournaledGateway).toEqual(selection.excluded ? dayExcluded : emptyExcluded);
				expect(sources.unjournaledGateway).toEqual(gateway.totals.unjournaledGateway);
				expect(sources.sources.reduce((sum, source) => sum + source.totalRequests, 0)).toBe(selection.canonical);
			}),
		);
		const allGateway = await api<GatewayStats>("/api/stats/gateway?range=all&source=gateway");
		const allSources = await api<SourcesStats>("/api/stats/sources?range=all&source=gateway");
		expect(allGateway.totals.totalRequests).toBe(5);
		expect(allGateway.totals.unjournaledRequests).toBe(3);
		expect(allGateway.totals.unjournaledGateway).toEqual({
			...dayExcluded,
			totalRequests: 3,
			totalInputTokens: 5020,
			totalOutputTokens: 502,
			totalTokens: 5522,
			totalCost: 14,
		});
		expect(allSources.unjournaledGateway).toEqual(allGateway.totals.unjournaledGateway);
		expect(allSources.sources.map(source => source.totalRequests)).toEqual([1]);
	});

	it("preserves unknown and partial measurements separately from measured zeros, including empty selections", async () => {
		const database = await initDb();
		const now = Date.now() - 60_000;
		const base = {
			timestamp: now,
			accountingStatus: "unjournaled" as const,
			status: "success",
			app: "omp",
			provider: "provider-omp",
			model: "model-omp",
		};
		insertGatewayFixtures(database, [
			{ ...base, id: "unknown", virtualKey: "Unknown" },
			{ ...base, id: "partial", virtualKey: "Partial", input: 7, tokens: 7 },
			{
				...base,
				id: "zero",
				virtualKey: "Zero",
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				tokens: 0,
				cost: 0,
			},
		]);
		const gateway = await api<GatewayStats>("/api/stats/gateway?range=all&source=gateway");
		const sources = await api<SourcesStats>("/api/stats/sources?range=all&source=gateway");
		expect(gateway.totals).toMatchObject({
			totalRequests: 3,
			pendingRequests: 0,
			unjournaledRequests: 3,
			unjournaledGateway: {
				additive: false,
				totalRequests: 3,
				totalInputTokens: 7,
				totalOutputTokens: 0,
				totalTokens: 7,
				totalCost: 0,
				unknownTokenRequests: 2,
				unpricedRequests: 2,
			},
		});
		expect(gateway.byVirtualKey.find(group => group.virtualKeyName === "Unknown")?.unjournaledGateway).toEqual({
			...emptyExcluded,
			totalRequests: 1,
			unknownTokenRequests: 1,
			unpricedRequests: 1,
		});
		expect(gateway.byVirtualKey.find(group => group.virtualKeyName === "Partial")?.unjournaledGateway).toEqual({
			...emptyExcluded,
			totalRequests: 1,
			totalInputTokens: 7,
			totalTokens: 7,
			unknownTokenRequests: 1,
			unpricedRequests: 1,
		});
		expect(gateway.byVirtualKey.find(group => group.virtualKeyName === "Zero")?.unjournaledGateway).toEqual({
			...emptyExcluded,
			totalRequests: 1,
			totalInputTokens: 0,
			totalOutputTokens: 0,
			totalCacheReadTokens: 0,
			totalCacheWriteTokens: 0,
			totalTokens: 0,
			totalCost: 0,
		});
		expect(sources.unjournaledGateway).toEqual(gateway.totals.unjournaledGateway);
		expect(sources.sources[0]?.totalRequests).toBe(0);
		const emptyGateway = await api<GatewayStats>("/api/stats/gateway?range=all&source=omp");
		const emptySources = await api<SourcesStats>("/api/stats/sources?range=all&source=omp");
		expect(emptyGateway.totals).toMatchObject({
			totalRequests: 0,
			unjournaledRequests: 0,
			clientSideFailureAfterGatewaySuccessRequests: 0,
		});
		expect(emptyGateway.totals.unjournaledGateway).toEqual(emptyExcluded);
		expect(emptyGateway.byVirtualKey).toEqual([]);
		expect(emptyGateway.byOutcome).toEqual([]);
		expect(emptySources.unjournaledGateway).toEqual(emptyExcluded);
	});
});
