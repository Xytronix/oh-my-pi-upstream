/**
 * Live intelligence/speed scores for the model picker.
 *
 * The bundled `models.json` freezes whatever scores the upstream index
 * published on the day it was generated. The index is re-scored (and
 * re-scaled) far more often than omp cuts a release, so a bundle-only picker
 * mixes vintages: a model scored under the old scale sits next to one scored
 * under the current one and the column mis-ranks them. New models carry no
 * score at all until the next regeneration.
 *
 * Scores therefore come from a live source, cached in `models.db` across
 * invocations. models.dev — the catalog omp already downloads — publishes no
 * scores at all, and the third-party mirror that added them is unattested
 * (undeclared methodology and index revision), so it is not used: the only
 * live source is Artificial Analysis' own API, which is attributed,
 * versioned, and requires the operator's own key.
 *
 * Opt in with `OMP_AA_API_KEY` (free key from artificialanalysis.ai), mirroring
 * the env-gated `OMP_BIFROST_BASE_URL` vendor catalog. `OMP_AA_METRIC=coding`
 * scores the picker on the coding index instead of the general one — every
 * omp role is coding work, so that ranks differently. Unset means no score
 * request leaves the machine and the bundled scores stand.
 *
 * Attribution is required when displaying these scores: https://artificialanalysis.ai/
 */
import { resolve } from "node:path";
import { getModelDbPath } from "@oh-my-pi/pi-utils";
import {
	type CatalogMetricRow,
	type CatalogMetricSnapshot,
	readCatalogMetricsCache,
	writeCatalogMetricsCache,
} from "../model-cache";
import type { CatalogScoreMetric, FetchImpl } from "../types";

/** Six hours: the index moves on release cadence, not on discovery cadence. */
const LIVE_METRICS_TTL_MS = 6 * 60 * 60 * 1000;
const LIVE_METRICS_FETCH_TIMEOUT_MS = 8_000;
/**
 * The legacy `/api/v2/data/llms/models` path returns 410 Gone after
 * 2026-11-04. `/language/models/free` is the public subset of the same shape
 * and accepts any tier's key, so a key whose tier does not cover the pro
 * endpoint (403) still yields headline indices and median performance.
 *
 * The publisher's rate limit is a fixed 24-hour window scoped to the
 * organisation, not the key — 100 requests on the free tier, shared by every
 * service using it. Prefer the gateway's `benchmarks` field (one refresh for
 * the whole fleet) over pointing each machine at the publisher.
 */
const AA_MODELS_URL = "https://artificialanalysis.ai/api/v2/language/models";
const AA_MODELS_FREE_URL = "https://artificialanalysis.ai/api/v2/language/models/free";
/**
 * A payload yielding only a handful of scored rows is a stub, a truncated
 * mirror, or an intercepted transport — caching it would pin the whole picker
 * to a few scores for the TTL, so such a snapshot is discarded, not persisted.
 */
const MIN_PLAUSIBLE_SCORED_ROWS = 64;
/** Bounds the page walk so a publisher-side pagination bug cannot spin the fetch. */
const MAX_SCORE_PAGES = 12;

export interface LoadLiveCatalogMetricsOptions {
	fetchImpl?: FetchImpl;
	now?: () => number;
	/** Cache location; defaults to the shared `models.db`. */
	dbPath?: string;
	timeoutMs?: number;
	/** Overrides `OMP_AA_API_KEY`; absent means no live source is configured. */
	apiKey?: string;
	/** Overrides `OMP_AA_METRIC`; `"coding"` scores on the coding index. */
	metric?: CatalogScoreMetric;
}

const inflight = new Map<string, Promise<CatalogMetricRow[]>>();
const memo = new Map<string, { at: number; rows: CatalogMetricRow[] }>();

/**
 * Free and Pro creators expose id/name, not a slug. Normalize the publisher's
 * name to the provider dialect used by classification; never admit a
 * providerless row as evidence for a different publisher's house id.
 */
function extractMetricRows(payload: unknown, metric: CatalogScoreMetric, version: number): CatalogMetricRow[] {
	if (!payload || typeof payload !== "object" || !("data" in payload) || !Array.isArray(payload.data)) {
		throw new Error("invalid model score response");
	}
	const scoreKey = metric === "coding" ? "artificial_analysis_coding_index" : "artificial_analysis_intelligence_index";
	const sources = {
		int: { source: "artificial-analysis", metric, intelligenceIndexVersion: version },
		tps: { source: "artificial-analysis", metric: "output-speed", intelligenceIndexVersion: version },
	} as const;
	const rows: CatalogMetricRow[] = [];
	for (const entry of payload.data) {
		if (!entry || typeof entry !== "object") continue;
		const id = "slug" in entry && typeof entry.slug === "string" ? entry.slug.trim() : undefined;
		if (!id || !("model_creator" in entry) || !entry.model_creator || typeof entry.model_creator !== "object")
			continue;
		const creator = entry.model_creator;
		if (!("name" in creator) || typeof creator.name !== "string") continue;
		const provider = creator.name
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "");
		if (!provider) continue;
		if (!("evaluations" in entry) || !entry.evaluations || typeof entry.evaluations !== "object") continue;
		const evaluations: Record<string, unknown> = entry.evaluations;
		const score = evaluations[scoreKey];
		if (score !== null && (typeof score !== "number" || !Number.isFinite(score))) continue;
		if (!("performance" in entry) || !entry.performance || typeof entry.performance !== "object") continue;
		const performance: Record<string, unknown> = entry.performance;
		const speed = performance.median_output_tokens_per_second;
		if (speed !== null && (typeof speed !== "number" || !Number.isFinite(speed))) continue;
		const int = typeof score === "number" ? score : undefined;
		const tps = typeof speed === "number" && speed > 0 ? speed : undefined;
		// Keep unmeasured rows as authoritative absences instead of resurrecting
		// a bundled score from a different index vintage.
		rows.push({
			provider,
			id,
			...(int !== undefined ? { int } : {}),
			...(tps !== undefined ? { tps } : {}),
			catalogMetricSources: sources,
		});
	}
	return rows;
}

/** Both endpoints use the numeric envelope version, never a document's example version. */
function indexVersion(payload: unknown): number {
	if (
		!payload ||
		typeof payload !== "object" ||
		!("intelligence_index_version" in payload) ||
		typeof payload.intelligence_index_version !== "number" ||
		!Number.isFinite(payload.intelligence_index_version) ||
		payload.intelligence_index_version <= 0
	) {
		throw new Error("missing model score index version");
	}
	return payload.intelligence_index_version;
}

/** Refuse an incomplete snapshot rather than quietly caching a bounded prefix. */
function totalPages(payload: unknown): number {
	if (!payload || typeof payload !== "object" || !("pagination" in payload)) {
		throw new Error("missing model score pagination");
	}
	const pagination = payload.pagination;
	if (!pagination || typeof pagination !== "object" || !("total_pages" in pagination)) {
		throw new Error("invalid model score pagination");
	}
	const pages = pagination.total_pages;
	if (typeof pages !== "number" || !Number.isInteger(pages) || pages < 1 || pages > MAX_SCORE_PAGES) {
		throw new Error("invalid model score page count");
	}
	return pages;
}

async function fetchMetricRows(
	options: LoadLiveCatalogMetricsOptions,
	apiKey: string,
	metric: CatalogScoreMetric,
): Promise<CatalogMetricSnapshot> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LIVE_METRICS_FETCH_TIMEOUT_MS);
	const request = (url: string, page: number): Promise<Response> =>
		(options.fetchImpl ?? fetch)(page > 1 ? `${url}?page=${page}` : url, {
			headers: { "x-api-key": apiKey, Accept: "application/json" },
			signal: controller.signal,
		});
	try {
		let url = AA_MODELS_URL;
		let response = await request(url, 1);
		// 403 means the key is valid but its tier does not cover this endpoint.
		if (response.status === 403) {
			url = AA_MODELS_FREE_URL;
			response = await request(url, 1);
		}
		if (!response.ok) throw new Error(`model score fetch failed: ${response.status}`);
		const first: unknown = await response.json();
		const version = indexVersion(first);
		const pages = totalPages(first);
		const rows = extractMetricRows(first, metric, version);
		const seen = new Set(rows.map(row => `${row.provider}\0${row.id}`));
		for (let page = 2; page <= pages; page++) {
			const next = await request(url, page);
			if (!next.ok) throw new Error(`model score fetch failed: ${next.status}`);
			const payload: unknown = await next.json();
			if (indexVersion(payload) !== version || totalPages(payload) !== pages) {
				throw new Error("model score methodology changed during pagination");
			}
			for (const row of extractMetricRows(payload, metric, version)) {
				const key = `${row.provider}\0${row.id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				rows.push(row);
			}
		}
		return { metric, intelligenceIndexVersion: version, rows };
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Scored rows, newest available first: process memo, fresh cache, live fetch,
 * then a stale cache. With no key configured nothing is requested and the
 * cached snapshot (if any) is served, so the bundled scores stand on a machine
 * that never opted in. Returns `[]` when every source is unavailable.
 * Concurrent callers share one fetch only for the same database and metric.
 */
export function loadLiveCatalogMetrics(options: LoadLiveCatalogMetricsOptions = {}): Promise<CatalogMetricRow[]> {
	const now = options.now ?? Date.now;
	const metric = options.metric ?? (process.env.OMP_AA_METRIC === "coding" ? "coding" : "intelligence");
	const dbPath = resolve(options.dbPath ?? getModelDbPath());
	const key = `${dbPath}\0${metric}`;
	const remembered = memo.get(key);
	if (remembered) {
		const age = now() - remembered.at;
		if (age >= 0 && age < LIVE_METRICS_TTL_MS) return Promise.resolve(remembered.rows);
	}
	const pending = inflight.get(key);
	if (pending) return pending;
	const cached = readCatalogMetricsCache(metric, LIVE_METRICS_TTL_MS, now, dbPath);
	const cachedScores = cached?.snapshot.rows.reduce(
		(count, row) => count + Number(row.int !== undefined || row.tps !== undefined),
		0,
	);
	const cachedRows =
		cachedScores !== undefined && cachedScores >= MIN_PLAUSIBLE_SCORED_ROWS ? cached?.snapshot.rows : undefined;
	if (cached?.fresh && cachedRows) {
		memo.set(key, { at: cached.updatedAt, rows: cachedRows });
		return Promise.resolve(cachedRows);
	}
	const apiKey = options.apiKey ?? process.env.OMP_AA_API_KEY?.trim();
	if (!apiKey) return Promise.resolve(cachedRows ?? []);
	const request: Promise<CatalogMetricRow[]> = (async () => {
		try {
			const snapshot = await fetchMetricRows(options, apiKey, metric);
			const scoredRows = snapshot.rows.reduce(
				(count, row) => count + Number(row.int !== undefined || row.tps !== undefined),
				0,
			);
			if (scoredRows < MIN_PLAUSIBLE_SCORED_ROWS) return cachedRows ?? snapshot.rows;
			const updatedAt = now();
			writeCatalogMetricsCache(snapshot, updatedAt, dbPath);
			memo.set(key, { at: updatedAt, rows: snapshot.rows });
			return snapshot.rows;
		} catch {
			return cachedRows ?? [];
		}
	})().finally(() => {
		if (inflight.get(key) === request) inflight.delete(key);
	});
	inflight.set(key, request);
	return request;
}

/** Test seam: drops the process memo and any in-flight fetch. */
export function resetLiveCatalogMetrics(): void {
	memo.clear();
	inflight.clear();
}
