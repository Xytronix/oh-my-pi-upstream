/**
 * Reranking of merged `web_search` fan-out results, cross-encoders first and the judge last:
 *
 * 1. the Bifrost gateway's `Jina_AI.sort_by_relevance` cross-encoder, when the gateway is configured (keyless);
 * 2. the `rerank` model role when `modelRoles.rerank` is set, otherwise a keyed Voyage `rerank-3-lite` row;
 * 3. the judgment rank endpoint's `search-results` purpose: one relevance `noul` per result from the judge role
 *    chain, scored under the server's own rubric.
 *
 * Each stage must rank every result exactly once with a finite score, or the next stage runs. All stages share
 * one {@link SEARCH_RERANK_BUDGET_MS} budget; each cross-encoder gets a short sub-deadline so the judge keeps time.
 *
 * With `providers.searchRerank.url` set, the judge request goes to that auth-gateway endpoint under the rank token
 * (`providers.searchRerank.tokenFile`, default the config root's `judgment-rank.token`); unset, the same endpoint
 * handler answers in-process through this host's judge role, so the purpose template, chunking, cache, usage
 * journal, and privacy gate are the endpoint's either way.
 */
import * as path from "node:path";
import { getConfigRootDir, logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../../config/model-registry";
import type { Settings } from "../../config/settings";
import {
	completeRanking,
	isRerankRoleConfigured,
	type RoleRerankRequest,
	rerankWithModels,
	rerankWithRole,
} from "../../decision/rerank-role";
import { createJudgmentRankHandler, JUDGMENT_RANK_LIMITS } from "../../judgment/rank";
import type { ModelUsageLedger } from "../../session/model-usage-journal";
import { cfgProvidersSearchRerankTokenFile, cfgProvidersSearchRerankUrl } from "../../session/settings";
import { callGatewayCode, resolveGatewayConfig, toStarlark } from "../gateway/bifrost-mcp";
import type { SearchSource } from "./types";

/** Rank budget every stage together answers within: small, so ranking never dominates a search's latency. */
export const SEARCH_RERANK_BUDGET_MS = 4000;
/** Transport slack past the budget for the endpoint's answer, or its own timeout error, to arrive. */
const TRANSPORT_MARGIN_MS = 1000;
/** Sub-deadline of each cross-encoder stage, so a slow one still leaves the judge most of the budget. */
const CROSS_ENCODER_BUDGET_MS = 1500;
/** Per-result text a cross-encoder reads; title and snippet carry the relevance signal. */
const CROSS_ENCODER_DOC_CHARS = 2000;

/** The `judge` a Jina gateway ranking reports. */
export const JINA_RERANKER = "jina-reranker";

/**
 * Providers whose own result order is already relevance-ranked by the engine; a single-provider answer from one
 * of them keeps that order instead of a judge rerank.
 */
const NATIVELY_RANKED_SEARCH_PROVIDERS: Readonly<Record<string, true>> = {
	exa: true,
	parallel: true,
	tavily: true,
	firecrawl: true,
	"firecrawl-dev": true,
	perplexity: true,
	brave: true,
};

export function isNativelyRankedSearchProvider(id: string): boolean {
	return Object.hasOwn(NATIVELY_RANKED_SEARCH_PROVIDERS, id);
}

/** Catalog ids of Voyage's `rerank-3-lite`: bare on direct and gateway routes, vendor-prefixed on OpenRouter. */
const VOYAGE_RERANK_IDS: Readonly<Record<string, true>> = { "rerank-3-lite": true, "voyageai/rerank-3-lite": true };

/**
 * The sandbox keeps only the column-0 `index:`/`relevance_score:` lines of Jina's YAML-style answer, so echoed
 * documents never push the reply past the gateway's 32 KiB return cap. Document text is indented in that answer,
 * so a document line can never pose as a ranking line.
 */
const JINA_PROJECTION =
	'"\\n".join([line for line in raw.split("\\n") if line.startswith("index: ") or line.startswith("relevance_score: ")]) if type(raw) == "string" else raw';

export interface SearchRerankOptions {
	settings: Settings;
	modelRegistry: ModelRegistry;
	/** Session the rerank-model key lookup and usage journal belong to. */
	sessionId?: string;
	/** Journals in-process rerank and judge spend into the session's totals; a remote endpoint journals on its own host. */
	usageLedger?: Partial<ModelUsageLedger>;
	/** The search's recency filter, judge context for how current a result must be. */
	recency?: string;
	signal?: AbortSignal;
}

export type SearchRerankResult =
	| {
			ok: true;
			sources: SearchSource[];
			/** The ranker: {@link JINA_RERANKER}, a rerank model's `provider/id`, or the judge model the endpoint names. */
			model: string;
			stage: "cross-encoder" | "judge";
	  }
	| { ok: false; reason: string };

interface StageRanking {
	order: number[];
	model: string;
}

/** A result as the judge reads it: title, snippet, and URL. */
function itemText(source: SearchSource): string {
	const text = [source.title, source.snippet, source.url].filter(Boolean).join("\n");
	return text.length > JUDGMENT_RANK_LIMITS.itemChars ? text.slice(0, JUDGMENT_RANK_LIMITS.itemChars) : text;
}

/** A result as a cross-encoder reads it: one bounded line of title, snippet, and URL. */
function crossEncoderText(source: SearchSource): string {
	const text = [source.title, source.snippet, source.url].filter(Boolean).join(" - ").replace(/\s+/g, " ").trim();
	return text.length > CROSS_ENCODER_DOC_CHARS ? text.slice(0, CROSS_ENCODER_DOC_CHARS) : text;
}

/**
 * Jina's ranking from `sort_by_relevance`'s text answer: blocks of `index: N`, `relevance_score: X`, and an
 * indented `document:` echo, most relevant first. `undefined` for any other shape (an upstream error string,
 * a score without an index).
 */
export function parseJinaRanking(value: unknown): { index: number; relevanceScore: number }[] | undefined {
	if (typeof value !== "string") return undefined;
	const results: { index: number; relevanceScore: number }[] = [];
	let current: { index: number; relevanceScore: number } | undefined;
	for (const raw of value.split("\n")) {
		const line = raw.trimEnd();
		const index = /^index: (\d+)$/.exec(line);
		if (index) {
			current = { index: Number(index[1]), relevanceScore: Number.NaN };
			results.push(current);
			continue;
		}
		const score = /^relevance_score: (\S+)$/.exec(line);
		if (!score) continue;
		if (!current || !Number.isNaN(current.relevanceScore)) return undefined;
		current.relevanceScore = Number(score[1]);
	}
	return results.length > 0 ? results : undefined;
}

async function rankWithJina(
	query: string,
	documents: string[],
	signal: AbortSignal,
): Promise<StageRanking | undefined> {
	if (!resolveGatewayConfig()) return undefined;
	const code = [
		`raw = Jina_AI.sort_by_relevance(documents=${toStarlark(documents)}, query=${toStarlark(query)}, top_n=${documents.length})`,
		`result = ${JINA_PROJECTION}`,
	].join("\n");
	try {
		const answer = await callGatewayCode(code, { signal, timeoutMs: CROSS_ENCODER_BUDGET_MS });
		const results = parseJinaRanking(answer);
		const ranking = results && completeRanking(results, documents.length);
		if (ranking) return { order: ranking.order, model: JINA_RERANKER };
		logger.debug("search rerank: incomplete Jina ranking");
	} catch (error) {
		logger.debug("search rerank: Jina failed", { error: error instanceof Error ? error.message : String(error) });
	}
	return undefined;
}

async function rankWithRerankModel(
	query: string,
	documents: string[],
	options: SearchRerankOptions,
	signal: AbortSignal,
): Promise<StageRanking | undefined> {
	const request: RoleRerankRequest = {
		settings: options.settings,
		registry: options.modelRegistry,
		sessionId: options.sessionId ?? "web-search",
		purpose: "search-results",
		query,
		documents,
		signal: AbortSignal.any([signal, AbortSignal.timeout(CROSS_ENCODER_BUDGET_MS)]),
		sink: options.usageLedger,
	};
	try {
		// With `modelRoles.rerank` unset, a keyed Voyage `rerank-3-lite` row stands in for the role.
		const ranking = isRerankRoleConfigured(options.settings)
			? await rerankWithRole(request)
			: await rerankWithModels(
					options.modelRegistry
						.getAvailable("rerank")
						.filter(model => model.api === "openrouter-rerank" && Object.hasOwn(VOYAGE_RERANK_IDS, model.id)),
					request,
				);
		return ranking ? { order: ranking.order, model: ranking.model } : undefined;
	} catch (error) {
		logger.debug("search rerank: rerank model failed", {
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

async function postRemote(
	url: string,
	settings: Settings,
	body: string,
	signal: AbortSignal,
): Promise<Response | string> {
	const tokenFile =
		cfgProvidersSearchRerankTokenFile.get(settings).trim() || path.join(getConfigRootDir(), "judgment-rank.token");
	let token: string;
	try {
		token = (await Bun.file(tokenFile).text()).trim();
	} catch {
		return `rank token file ${tokenFile} is unreadable`;
	}
	return fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
		body,
		signal,
	});
}

function postInProcess(body: string, options: SearchRerankOptions, signal: AbortSignal): Promise<Response> {
	// The handler authenticates every request; an in-process call holds a one-off token only it knows.
	const token = `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const handle = createJudgmentRankHandler({
		registry: options.modelRegistry,
		loadSettings: async () => options.settings,
		loadToken: async () => token,
		usageLedger: options.usageLedger,
	});
	return handle(
		new Request("http://in-process/internal/judgment/rank", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
			body,
			signal,
		}),
	);
}

async function errorText(response: Response): Promise<string> {
	const body = (await response.json().catch(() => undefined)) as { error?: unknown } | undefined;
	return typeof body?.error === "string" && body.error
		? `rank endpoint answered ${response.status} (${body.error})`
		: `rank endpoint answered ${response.status}`;
}

/**
 * Orders `sources` by relevance to `query`, highest first, through the first stage that ranks every result:
 * Jina on the gateway, the rerank role or a Voyage rerank model, then the judge (equal judge scores keep their
 * merge order). Never invents a score: when no stage answers completely, returns the judge stage's failure
 * reason. Throws only when `options.signal` aborts.
 */
export async function rerankSearchSources(
	query: string,
	sources: readonly SearchSource[],
	options: SearchRerankOptions,
): Promise<SearchRerankResult> {
	const started = performance.now();
	const deadline = AbortSignal.timeout(SEARCH_RERANK_BUDGET_MS + TRANSPORT_MARGIN_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	const timedOut = { ok: false, reason: `timed out after ${SEARCH_RERANK_BUDGET_MS / 1000}s` } as const;
	const cappedQuery =
		query.length > JUDGMENT_RANK_LIMITS.queryChars ? query.slice(0, JUDGMENT_RANK_LIMITS.queryChars) : query;

	const documents = sources.map(crossEncoderText);
	for (const stage of [
		() => rankWithJina(cappedQuery, documents, signal),
		() => rankWithRerankModel(cappedQuery, documents, options, signal),
	]) {
		const ranking = await stage();
		options.signal?.throwIfAborted();
		if (ranking) {
			return {
				ok: true,
				sources: ranking.order.map(index => sources[index]!),
				model: ranking.model,
				stage: "cross-encoder",
			};
		}
		if (deadline.aborted) return timedOut;
	}

	const items = sources.map((source, index) => ({ id: `r${index}`, text: itemText(source) }));
	const remaining = SEARCH_RERANK_BUDGET_MS - (performance.now() - started);
	const body = JSON.stringify({
		version: 1,
		purpose: "search-results",
		query: cappedQuery,
		...(options.recency ? { context: { recency: options.recency } } : {}),
		items,
		budgetMs: Math.max(JUDGMENT_RANK_LIMITS.minBudgetMs, Math.floor(remaining)),
	});
	const url = cfgProvidersSearchRerankUrl.get(options.settings).trim();
	let payload: unknown;
	try {
		const response = url
			? await postRemote(url, options.settings, body, signal)
			: await postInProcess(body, options, signal);
		if (typeof response === "string") return { ok: false, reason: response };
		if (!response.ok) return { ok: false, reason: await errorText(response) };
		payload = await response.json();
	} catch (error) {
		options.signal?.throwIfAborted();
		if (deadline.aborted) return timedOut;
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const scores = (payload as { scores?: unknown } | null)?.scores;
	const model = (payload as { model?: unknown } | null)?.model;
	if (scores === null || typeof scores !== "object" || Object.keys(scores).length !== items.length)
		return { ok: false, reason: "invalid rank response" };
	const scored: { source: SearchSource; index: number; score: number }[] = [];
	for (const [index, item] of items.entries()) {
		const score = (scores as Record<string, unknown>)[item.id];
		if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1)
			return { ok: false, reason: "invalid rank response" };
		scored.push({ source: sources[index]!, index, score });
	}
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return {
		ok: true,
		sources: scored.map(entry => entry.source),
		model: typeof model === "string" ? model : "",
		stage: "judge",
	};
}
