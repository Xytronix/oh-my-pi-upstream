import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadLiveCatalogMetrics, resetLiveCatalogMetrics } from "@oh-my-pi/pi-catalog/identity/live-metrics";
import { CatalogMetricsIndex } from "@oh-my-pi/pi-catalog/identity/metrics";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { writeCatalogMetricsCache } from "@oh-my-pi/pi-catalog/model-cache";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

/** Shaped after the documented Artificial Analysis LLM endpoint response. */
function aaModel(slug: string, intelligence: number | null, coding: number | null, tps: number | null = null) {
	return {
		id: `id-${slug}`,
		name: slug,
		slug,
		release_date: null,
		model_creator: { id: "creator-anthropic", name: "Anthropic" },
		evaluations: {
			artificial_analysis_intelligence_index: intelligence,
			artificial_analysis_coding_index: coding,
			artificial_analysis_agentic_index: null,
			artificial_analysis_finance_and_accounting_index: null,
			artificial_analysis_strategy_and_ops_index: null,
			artificial_analysis_legal_index: null,
			artificial_analysis_healthcare_and_medical_index: null,
			artificial_analysis_engineering_index: null,
			artificial_analysis_economics_index: null,
		},
		artificial_analysis_intelligence_index_cost: null,
		pricing: {
			price_1m_input_tokens: null,
			price_1m_output_tokens: null,
			price_1m_cache_hit_tokens: null,
			price_1m_cache_write_tokens: null,
		},
		performance: {
			median_output_tokens_per_second: tps,
			median_time_to_first_token_seconds: null,
			median_time_to_first_answer_token_seconds: null,
			median_end_to_end_response_time_seconds: null,
		},
	};
}

/** A current Free response large enough to pass the plausibility floor. */
function aaPayload(version = 4.3) {
	const data = [aaModel("claude-opus-5", 54.1, 47.3, 59.1)];
	for (let index = 0; index < 80; index++) data.push(aaModel(`model-${index}`, index, index / 2));
	return {
		tier: "free",
		intelligence_index_version: version,
		pagination: { page: 1, page_size: 200, total_pages: 1, has_more: false },
		data,
	};
}

const dbPaths: string[] = [];

function tempDbPath(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-live-metrics-"));
	const dbPath = path.join(dir, "models.db");
	dbPaths.push(dbPath);
	return dbPath;
}

function stubFetch(respond: (url: string) => Response | Promise<Response>): {
	impl: FetchImpl;
	calls: () => number;
	keys: string[];
} {
	let calls = 0;
	const keys: string[] = [];
	const impl = Object.assign(
		(input: Parameters<FetchImpl>[0], init?: Parameters<FetchImpl>[1]) => {
			calls++;
			const header = new Headers(init?.headers).get("x-api-key");
			if (header) keys.push(header);
			return Promise.resolve(respond(String(input)));
		},
		{ preconnect: fetch.preconnect },
	) as unknown as FetchImpl;
	return { impl, calls: () => calls, keys };
}

afterEach(() => {
	resetLiveCatalogMetrics();
	for (const dbPath of dbPaths.splice(0)) fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

describe("loadLiveCatalogMetrics", () => {
	test("requests nothing when no key is configured", async () => {
		const { impl, calls } = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		expect(await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "" })).toEqual([]);
		expect(calls()).toBe(0);
	});

	test("maps the intelligence index and speed, authenticating with the key", async () => {
		const { impl, keys } = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });

		expect(keys).toEqual(["k"]);
		expect(rows).toHaveLength(81);
		expect(rows[0]).toEqual({
			provider: "anthropic",
			id: "claude-opus-5",
			int: 54.1,
			tps: 59.1,
			catalogMetricSources: {
				int: { source: "artificial-analysis", metric: "intelligence", intelligenceIndexVersion: 4.3 },
				tps: { source: "artificial-analysis", metric: "output-speed", intelligenceIndexVersion: 4.3 },
			},
		});
	});

	test("scores on the coding index when asked", async () => {
		const { impl } = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		const rows = await loadLiveCatalogMetrics({
			fetchImpl: impl,
			dbPath: tempDbPath(),
			apiKey: "k",
			metric: "coding",
		});
		expect(rows[0]?.int).toBe(47.3);
	});

	test("keeps null measurements absent and accepts a measured zero score", async () => {
		const payload = aaPayload();
		payload.data.push(aaModel("unmeasured", null, null));
		payload.data.push(aaModel("zero-score", 0, 0));
		const { impl } = stubFetch(() => new Response(JSON.stringify(payload), { status: 200 }));
		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });
		const unmeasured = rows.find(row => row.id === "unmeasured");
		expect(unmeasured).toBeDefined();
		expect(unmeasured?.int).toBeUndefined();
		expect(unmeasured?.tps).toBeUndefined();
		expect(rows.find(row => row.id === "zero-score")?.int).toBe(0);
		expect(rows.find(row => row.id === "zero-score")?.tps).toBeUndefined();
	});

	test("falls back to the free endpoint when the key's tier is refused", async () => {
		const urls: string[] = [];
		let calls = 0;
		const impl = Object.assign(
			(input: Parameters<FetchImpl>[0], _init?: Parameters<FetchImpl>[1]) => {
				urls.push(String(input));
				calls++;
				return Promise.resolve(
					calls === 1
						? new Response(JSON.stringify({ error: "tier" }), { status: 403 })
						: new Response(JSON.stringify(aaPayload()), { status: 200 }),
				);
			},
			{ preconnect: fetch.preconnect },
		) as unknown as FetchImpl;

		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });
		expect(rows).toHaveLength(81);
		expect(urls[0]).toBe("https://artificialanalysis.ai/api/v2/language/models");
		expect(urls[1]).toBe("https://artificialanalysis.ai/api/v2/language/models/free");
	});

	test("walks every page the envelope advertises", async () => {
		// The supported endpoints page at 200 rows: reading page 1 only drops
		// three quarters of the scored catalog.
		const pages = [
			aaModel("claude-opus-5", 54.1, 47.3, 59.1),
			aaModel("gpt-6-astra", 54.7, 46.0, 87.5),
			aaModel("grok-4-6", 50.6, 44.0, 60.4),
		].map((entry, index) => ({
			...aaPayload(),
			data: [entry],
			pagination: { page: index + 1, page_size: 200, total_pages: 3, has_more: index < 2 },
		}));
		const urls: string[] = [];
		let page = 0;
		const impl = Object.assign(
			(input: Parameters<FetchImpl>[0], _init?: Parameters<FetchImpl>[1]) => {
				urls.push(String(input));
				const body = pages[page++];
				return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
			},
			{ preconnect: fetch.preconnect },
		) as unknown as FetchImpl;

		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });
		expect(rows.map(row => row.id)).toEqual(["claude-opus-5", "gpt-6-astra", "grok-4-6"]);
		expect(urls).toHaveLength(3);
		expect(urls[1]).toContain("?page=2");
		expect(urls[2]).toContain("?page=3");
	});

	test("serves a cached snapshot without touching the network", async () => {
		const dbPath = tempDbPath();
		const warm = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		await loadLiveCatalogMetrics({ fetchImpl: warm.impl, dbPath, apiKey: "k" });
		expect(warm.calls()).toBe(1);

		resetLiveCatalogMetrics();
		const cold = stubFetch(() => {
			throw new Error("network must not be used for a fresh cache");
		});
		expect(await loadLiveCatalogMetrics({ fetchImpl: cold.impl, dbPath, apiKey: "k" })).toHaveLength(81);
		expect(cold.calls()).toBe(0);
	});

	test("keeps an expired snapshot when the source is unreachable", async () => {
		const dbPath = tempDbPath();
		const start = 1_000_000;
		const warm = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		await loadLiveCatalogMetrics({ fetchImpl: warm.impl, dbPath, apiKey: "k", now: () => start });

		resetLiveCatalogMetrics();
		const failing = stubFetch(() => new Response("nope", { status: 401 }));
		const aWeekLater = start + 7 * 24 * 60 * 60 * 1000;
		const rows = await loadLiveCatalogMetrics({
			fetchImpl: failing.impl,
			dbPath,
			apiKey: "k",
			now: () => aWeekLater,
		});

		expect(failing.calls()).toBeGreaterThan(0);
		expect(rows).toHaveLength(81);
	});

	test("never caches a stub-sized payload over a real snapshot", async () => {
		const dbPath = tempDbPath();
		const real = stubFetch(() => new Response(JSON.stringify(aaPayload()), { status: 200 }));
		await loadLiveCatalogMetrics({ fetchImpl: real.impl, dbPath, apiKey: "k" });

		resetLiveCatalogMetrics();
		const truncated = stubFetch(
			() =>
				new Response(JSON.stringify({ ...aaPayload(), data: [aaModel("claude-opus-5", 1, 1)] }), { status: 200 }),
		);
		const rows = await loadLiveCatalogMetrics({
			fetchImpl: truncated.impl,
			dbPath,
			apiKey: "k",
			now: () => 5_000_000,
		});
		expect(rows).toHaveLength(81);
		expect(rows[0]?.int).toBe(54.1);
	});

	test("accepts the Pro creator shape without a slug and keeps dialect matches identity-gated", async () => {
		const payload = aaPayload();
		const proModel = {
			...payload.data[0]!,
			model_creator: { id: "creator-anthropic", name: "Anthropic", country: "us" },
		};
		const { impl } = stubFetch(() =>
			Response.json({ ...payload, tier: "pro", data: [proModel, ...payload.data.slice(1)] }),
		);
		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });
		const index = new CatalogMetricsIndex();
		index.addLive(rows);
		const modelFor = (id: string) =>
			buildModel({
				id,
				name: "Claude Opus",
				provider: "cursor",
				api: "openai-completions",
				baseUrl: "https://example.test/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 8192,
			});
		const model = modelFor("claude-opus-5-high-fast");
		expect(index.resolve(model)?.int).toBe(54.1);
		expect(index.resolve(modelFor("claude-opus-4-high-fast"))).toBeUndefined();
	});

	test("does not treat a null creator as publisher evidence", async () => {
		const payload = aaPayload();
		const { impl } = stubFetch(() =>
			Response.json({
				...payload,
				data: [...payload.data, { ...aaModel("kimi-k3", 99, 99), model_creator: null }],
			}),
		);
		const rows = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" });
		expect(rows.some(row => row.id === "kimi-k3")).toBe(false);
		expect(rows.every(row => row.provider.length > 0)).toBe(true);
	});

	test.each(["intelligence", "coding"] as const)(
		"rejects a paginated %s snapshot spanning index versions",
		async metric => {
			const payload = aaPayload();
			const pages = [
				{ ...payload, pagination: { ...payload.pagination, total_pages: 2, has_more: true } },
				{ ...aaPayload(4.4), pagination: { ...payload.pagination, page: 2, total_pages: 2 } },
			];
			const { impl, calls } = stubFetch(url => Response.json(pages[url.includes("page=2") ? 1 : 0]));
			const dbPath = tempDbPath();
			expect(await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k", metric })).toEqual([]);
			expect(calls()).toBe(2);
			resetLiveCatalogMetrics();
			expect(await loadLiveCatalogMetrics({ dbPath, apiKey: "", metric })).toEqual([]);
		},
	);

	test("keeps a whole stale vintage if a newer paginated refresh changes version", async () => {
		const dbPath = tempDbPath();
		const warm = stubFetch(() => Response.json(aaPayload(4.2)));
		await loadLiveCatalogMetrics({ fetchImpl: warm.impl, dbPath, apiKey: "k", now: () => 1_000 });
		resetLiveCatalogMetrics();
		const changing = stubFetch(url =>
			Response.json({
				...aaPayload(url.includes("page=2") ? 4.4 : 4.3),
				pagination: {
					page: url.includes("page=2") ? 2 : 1,
					page_size: 200,
					total_pages: 2,
					has_more: !url.includes("page=2"),
				},
			}),
		);
		const rows = await loadLiveCatalogMetrics({
			fetchImpl: changing.impl,
			dbPath,
			apiKey: "k",
			now: () => 30_000_000,
		});
		expect(rows).toHaveLength(81);
		expect(new Set(rows.map(row => row.catalogMetricSources?.int?.intelligenceIndexVersion))).toEqual(new Set([4.2]));
	});

	test.each([undefined, "4.3", null])("refuses an absent or nonnumeric envelope version (%s)", async version => {
		const { impl } = stubFetch(() => Response.json({ ...aaPayload(), intelligence_index_version: version }));
		expect(await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath: tempDbPath(), apiKey: "k" })).toEqual([]);
	});

	test("isolates memoized and persisted intelligence and coding scores", async () => {
		const dbPath = tempDbPath();
		const { impl, calls } = stubFetch(() => Response.json(aaPayload()));
		const intelligence = await loadLiveCatalogMetrics({
			fetchImpl: impl,
			dbPath,
			apiKey: "k",
			metric: "intelligence",
		});
		const coding = await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k", metric: "coding" });
		expect(intelligence[0]?.int).toBe(54.1);
		expect(coding[0]?.int).toBe(47.3);
		expect(coding[0]?.catalogMetricSources?.int?.metric).toBe("coding");
		expect(calls()).toBe(2);
		resetLiveCatalogMetrics();
		const cachedIntelligence = await loadLiveCatalogMetrics({ dbPath, apiKey: "", metric: "intelligence" });
		const cachedCoding = await loadLiveCatalogMetrics({ dbPath, apiKey: "", metric: "coding" });
		expect(cachedIntelligence[0]?.int).toBe(54.1);
		expect(cachedCoding[0]?.int).toBe(47.3);
		expect(cachedCoding[0]?.catalogMetricSources).toEqual(coding[0]?.catalogMetricSources);
	});

	test("isolates database snapshots in memory as well as on disk", async () => {
		const dbPath = tempDbPath();
		const otherDbPath = tempDbPath();
		const first = stubFetch(() => Response.json(aaPayload(4.2)));
		const second = stubFetch(() => Response.json(aaPayload(4.4)));
		await loadLiveCatalogMetrics({ fetchImpl: first.impl, dbPath, apiKey: "k" });
		const other = await loadLiveCatalogMetrics({ fetchImpl: second.impl, dbPath: otherDbPath, apiKey: "k" });
		expect(second.calls()).toBe(1);
		expect(other[0]?.catalogMetricSources?.int?.intelligenceIndexVersion).toBe(4.4);
		resetLiveCatalogMetrics();
		const original = await loadLiveCatalogMetrics({ dbPath, apiKey: "" });
		expect(original[0]?.catalogMetricSources?.int?.intelligenceIndexVersion).toBe(4.2);
	});

	test("shares in-flight work only within one metric and database", async () => {
		const dbPath = tempDbPath();
		const otherDbPath = tempDbPath();
		const respond: ((response: Response) => void)[] = [];
		const { impl, calls } = stubFetch(() => new Promise<Response>(resolve => respond.push(resolve)));
		const intelligence = loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k", metric: "intelligence" });
		const duplicate = loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k", metric: "intelligence" });
		const coding = loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k", metric: "coding" });
		const other = loadLiveCatalogMetrics({
			fetchImpl: impl,
			dbPath: otherDbPath,
			apiKey: "k",
			metric: "intelligence",
		});
		expect(calls()).toBe(3);
		for (const resolve of respond) resolve(Response.json(aaPayload()));
		const [first, same, second, third] = await Promise.all([intelligence, duplicate, coding, other]);
		expect(first).toBe(same);
		expect(first[0]?.int).toBe(54.1);
		expect(second[0]?.int).toBe(47.3);
		expect(third[0]?.int).toBe(54.1);
	});

	test("rejects a cache payload whose rows do not belong to its envelope vintage", async () => {
		const dbPath = tempDbPath();
		const warm = stubFetch(() => Response.json(aaPayload()));
		const rows = await loadLiveCatalogMetrics({ fetchImpl: warm.impl, dbPath, apiKey: "k", now: () => 1_000 });
		resetLiveCatalogMetrics();
		writeCatalogMetricsCache({ metric: "intelligence", intelligenceIndexVersion: 4.4, rows }, 1_000, dbPath);
		const refresh = stubFetch(() => Response.json(aaPayload(4.4)));
		const current = await loadLiveCatalogMetrics({ fetchImpl: refresh.impl, dbPath, apiKey: "k", now: () => 1_001 });
		expect(refresh.calls()).toBe(1);
		expect(current[0]?.catalogMetricSources?.int?.intelligenceIndexVersion).toBe(4.4);
	});

	test("does not retry exhausted quotas or persist a partial page walk", async () => {
		const dbPath = tempDbPath();
		const payload = aaPayload();
		const { impl, calls } = stubFetch(url =>
			url.includes("page=2")
				? new Response("quota exhausted", { status: 429 })
				: Response.json({ ...payload, pagination: { ...payload.pagination, total_pages: 2, has_more: true } }),
		);
		expect(await loadLiveCatalogMetrics({ fetchImpl: impl, dbPath, apiKey: "k" })).toEqual([]);
		expect(calls()).toBe(2);
		resetLiveCatalogMetrics();
		expect(await loadLiveCatalogMetrics({ dbPath, apiKey: "" })).toEqual([]);
	});
});
