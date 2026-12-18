/**
 * Bifrost MCP Gateway Search Providers
 *
 * One transport, several providers: every search backend that lives behind a
 * self-hosted Bifrost MCP gateway (https://github.com/maximhq/bifrost) becomes
 * a first-class `web_search` provider instead of something the agent has to
 * reach through generic MCP tool calls.
 *
 * The gateway wire protocol — a Starlark snippet shipped through
 * `tools/call executeToolCode` — lives in `../../gateway/bifrost-mcp`, shared
 * with the `deep_research` providers. Adding another gateway-hosted search
 * backend means adding one provider class with a {@link GatewayToolCall} and a
 * normalizer.
 *
 * Configuration (env):
 *   BIFROST_MCP_ENDPOINT / BIFROST_MCP_URL  - gateway MCP URL (e.g. https://gateway.example/mcp)
 *   BIFROST_MCP_API_KEY / BIFROST_API_KEY   - virtual key with MCP grants for the backing clients
 *   BIFROST_SERPAPI_ENGINE                  - SerpApi engine for `serpapi` (default: google_light, google with a recency filter)
 */

import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { $env } from "@oh-my-pi/pi-utils";
import {
	asArray,
	asRecord,
	callGatewayTool as callGateway,
	GatewayError,
	type GatewayToolCall,
	gatewayText as text,
	httpUrl,
	nonEmpty as trimmed,
	pushUnique as pushSource,
	resolveGatewayConfig,
} from "../../gateway/bifrost-mcp";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery, type QuerySyntax } from "../query";
import type { AnySearchProviderId, SearchResponse, SearchSource } from "../types";
import { getSearchProviderLabel, SearchProviderError } from "../types";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { classifyProviderHttpError } from "./utils";
import { hasSerpApiKey, searchSerpApi as searchSerpApiDirect } from "./serpapi";
import { fetchYouTubeTranscript, renderYouTubeTranscript, youtubeVideoId } from "../../youtube-transcript";

export type { GatewayToolCall } from "../../gateway/bifrost-mcp";

/**
 * A planned search: the gateway call plus the result budget its normalizer
 * must honour. Returned together so the count never has to be read back out
 * of the untyped argument bag.
 */
export interface PlannedSearch {
	call: GatewayToolCall;
	numResults: number;
}

/**
 * Run a gateway tool call as a named search provider, re-raising transport
 * failures as provider failures so the fallback chain keeps its HTTP
 * classification (credit exhaustion, auth) and its per-provider summary.
 */
export function callGatewayTool(
	provider: AnySearchProviderId,
	call: GatewayToolCall,
	params: Pick<SearchParams, "signal" | "timeoutMs" | "fetch">,
): Promise<unknown> {
	return asProviderCall(provider, () =>
		callGateway(call, { signal: params.signal, timeoutMs: params.timeoutMs, fetch: params.fetch }),
	);
}

/** Run `run`, re-raising a {@link GatewayError} as `provider`'s classified failure. */
async function asProviderCall<T>(provider: AnySearchProviderId, run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (!(error instanceof GatewayError)) throw error;
		const classified =
			error.status !== undefined && error.body !== undefined
				? classifyProviderHttpError(provider, error.status, error.body)
				: null;
		throw classified ?? new SearchProviderError(provider, error.message, error.status);
	}
}

// --------------------------------------------------------------------------
// SerpApi — real Google SERP data (organic, answer box, news, knowledge graph)
// --------------------------------------------------------------------------

/** Light engine: fast and small, but it takes no `tbs`, so it cannot filter by date. */
const SERPAPI_DEFAULT_ENGINE = "google_light";
/** Full engine, used when a recency filter needs `tbs`. */
const SERPAPI_RECENCY_ENGINE = "google";
/**
 * The full `google` engine answers 40 KB and more, past the gateway's 32 KiB
 * `executeToolCode` cap; this projection keeps only the fields the normalizer reads.
 */
const SERPAPI_GOOGLE_JSON_RESTRICTOR =
	"organic_results[].{title,link,snippet,description,date,source},news_results[].{title,link,snippet,description,date,source},answer_box,knowledge_graph.{title,description,website,source},related_questions[].{question},search_metadata.{id},error";
const SERPAPI_DEFAULT_NUM_RESULTS = 10;
const SERPAPI_MAX_NUM_RESULTS = 20;

/** Google parses the full classic operator set inline, `before:`/`after:` included. */
const SERPAPI_QUERY_SYNTAX: QuerySyntax = GOOGLE_QUERY_SYNTAX;

const SERPAPI_RECENCY: Record<"day" | "week" | "month" | "year", string> = {
	day: "qdr:d",
	week: "qdr:w",
	month: "qdr:m",
	year: "qdr:y",
};

export function buildSerpApiCall(params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, SERPAPI_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, SERPAPI_DEFAULT_NUM_RESULTS, SERPAPI_MAX_NUM_RESULTS),
	);
	const engine =
		trimmed($env.BIFROST_SERPAPI_ENGINE) ?? (params.recency ? SERPAPI_RECENCY_ENGINE : SERPAPI_DEFAULT_ENGINE);
	return {
		numResults,
		call: {
			server: "SerpAPI",
			tool: "search",
			args: {
				mode: "compact",
				params: {
					q: query,
					engine,
					num: numResults,
					tbs: params.recency ? SERPAPI_RECENCY[params.recency] : undefined,
					json_restrictor: engine === "google" ? SERPAPI_GOOGLE_JSON_RESTRICTOR : undefined,
				},
			},
		},
	};
}

/** Answer-box text, flattened across the shapes SerpApi uses per engine. */
function serpApiAnswer(box: Record<string, unknown> | null): string | undefined {
	if (!box) return undefined;
	const parts = [text(box.answer), text(box.result), text(box.snippet)];
	const list = asArray(box.list ?? box.snippet_highlighted_words)
		.map(entry => text(entry))
		.filter((entry): entry is string => Boolean(entry));
	if (list.length > 0) parts.push(list.map(entry => `- ${entry}`).join("\n"));
	const answer = parts.filter(Boolean).join("\n");
	return answer || undefined;
}

export function normalizeSerpApiResponse(value: unknown, numResults: number): SearchResponse {
	const root = asRecord(value);
	if (!root) {
		throw new SearchProviderError("serpapi", "SerpApi returned no structured results.", 204);
	}
	const error = text(root.error);
	if (error && asArray(root.organic_results).length === 0) {
		throw new SearchProviderError("serpapi", `SerpApi error: ${error}`, 502);
	}

	const sources: SearchSource[] = [];
	const seen = new Set<string>();

	const knowledge = asRecord(root.knowledge_graph);
	if (knowledge) {
		const url = httpUrl(asRecord(knowledge.source)?.link) ?? httpUrl(knowledge.website);
		const title = text(knowledge.title, 300);
		if (url && title) {
			pushSource(sources, seen, { title, url, snippet: text(knowledge.description) });
		}
	}

	for (const entry of [...asArray(root.organic_results), ...asArray(root.news_results)]) {
		if (sources.length >= numResults) break;
		const result = asRecord(entry);
		if (!result) continue;
		const url = httpUrl(result.link);
		const title = text(result.title, 300);
		if (!url || !title) continue;
		const date = text(result.date, 100);
		pushSource(sources, seen, {
			title,
			url,
			snippet: text(result.snippet) ?? text(result.description),
			publishedDate: date,
			ageSeconds: dateToAgeSeconds(typeof result.date === "string" ? result.date : undefined),
			author: text(result.source, 200),
		});
	}

	const relatedQuestions = asArray(root.related_questions)
		.map(entry => text(asRecord(entry)?.question, 300))
		.filter((question): question is string => Boolean(question));

	return {
		provider: "serpapi",
		answer: serpApiAnswer(asRecord(root.answer_box)),
		sources,
		relatedQuestions: relatedQuestions.length > 0 ? relatedQuestions : undefined,
		requestId: text(asRecord(root.search_metadata)?.id, 100),
		authMode: "bifrost-gateway",
	};
}

export async function searchSerpApi(params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildSerpApiCall(params);
	return normalizeSerpApiResponse(await callGatewayTool("serpapi", call, params), numResults);
}

/**
 * SerpApi multi-engine SERP data: the direct REST API when a SerpApi key is
 * configured, else the Bifrost MCP gateway's SerpApi client.
 */
export class SerpApiProvider extends SearchProvider {
	readonly id = "serpapi";
	readonly label = "SerpApi";

	isAvailable(authStorage: AuthStorage): boolean {
		return hasSerpApiKey(authStorage) || resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return hasSerpApiKey(params.authStorage) ? searchSerpApiDirect(params) : searchSerpApi(params);
	}
}

// --------------------------------------------------------------------------
// SerpApi verticals — one engine each, answered as Markdown
// --------------------------------------------------------------------------

/**
 * SerpApi engines exposed as their own providers. Their JSON replies run to
 * 40-60 KB, past the gateway's 32 KiB `executeToolCode` cap, so each asks for
 * SerpApi's Markdown rendering (`output: "md"`, 7-20 KB) and reads its result
 * tables.
 */
const SERPAPI_VERTICAL_ENGINES = {
	"serpapi-scholar": "google_scholar",
	"serpapi-news": "google_news",
	"serpapi-patents": "google_patents",
	"serpapi-forums": "google_forums",
} as const;

export type SerpApiVerticalId = keyof typeof SERPAPI_VERTICAL_ENGINES;

/** Google News takes recency as a `when:` operator inside the query. */
const SERPAPI_NEWS_WHEN: Record<"day" | "week" | "month" | "year", string> = {
	day: "1d",
	week: "7d",
	month: "30d",
	year: "1y",
};

/** Each engine's own date filter, as documented on serpapi.com. */
function serpApiVerticalRecency(
	id: SerpApiVerticalId,
	recency: "day" | "week" | "month" | "year",
): { query?: string; params: Record<string, string | number> } {
	const start = new Date(Date.now() - X_RECENCY_DAYS[recency] * 86_400_000);
	switch (id) {
		case "serpapi-news":
			return { query: `when:${SERPAPI_NEWS_WHEN[recency]}`, params: {} };
		case "serpapi-scholar":
			return { params: { as_ylo: start.getUTCFullYear() } };
		case "serpapi-patents":
			return { params: { after: `publication:${start.toISOString().slice(0, 10).replaceAll("-", "")}` } };
		case "serpapi-forums":
			return { params: { tbs: SERPAPI_RECENCY[recency] } };
	}
}

export function buildSerpApiVerticalCall(id: SerpApiVerticalId, params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const formatted = parsed.hasDirectives ? formatQuery(parsed, SERPAPI_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, SERPAPI_DEFAULT_NUM_RESULTS, SERPAPI_MAX_NUM_RESULTS),
	);
	const recency = params.recency ? serpApiVerticalRecency(id, params.recency) : undefined;
	const query = recency?.query ? `${formatted} ${recency.query}` : formatted;
	return {
		numResults,
		call: {
			server: "SerpAPI",
			tool: "search",
			args: {
				mode: "compact",
				params: {
					q: query,
					engine: SERPAPI_VERTICAL_ENGINES[id],
					output: "md",
					// Scholar takes 1-20 results per page; the other engines page at their own size.
					num: id === "serpapi-scholar" ? numResults : undefined,
					...recency?.params,
				},
			},
		},
	};
}

/** Cells of one Markdown table row; `\|` is a literal pipe inside a cell. */
function tableCells(line: string): string[] {
	return line
		.trim()
		.replace(/^\|/, "")
		.replace(/\|$/, "")
		.split(/(?<!\\)\|/)
		.map(cell => cell.replaceAll("\\|", "|").trim());
}

const MARKDOWN_LINK = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/;

/**
 * Read the result tables (`## … Results` sections) of SerpApi's Markdown
 * rendering. Columns are matched by header name, since each engine lays its
 * table out differently: the title cell carries a Markdown link (patents put
 * a bare URL in `Patent Link` instead).
 */
export function normalizeSerpApiMarkdown(provider: SerpApiVerticalId, value: unknown, limit: number): SearchResponse {
	if (typeof value !== "string" || !value.trim()) {
		throw new SearchProviderError(provider, "SerpApi returned no Markdown result.", 204);
	}
	const frontMatter = /^---\n[\s\S]*?\n---\n/.exec(value);
	const body = frontMatter ? value.slice(frontMatter[0].length) : value;
	// SerpApi renders a failed or empty search as an `## Error` section holding its message.
	const upstreamError = /^## Error\n+([^\n]+)/m.exec(body);
	if (upstreamError) {
		throw new SearchProviderError(provider, `SerpApi error: ${upstreamError[1].trim()}`, 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const section of body.split(/^## /m).slice(1)) {
		const [heading = "", ...lines] = section.split("\n");
		if (!/results$/i.test(heading.trim())) continue;
		const rows = lines.filter(line => line.trimStart().startsWith("|"));
		const header = rows[0] ? tableCells(rows[0]).map(cell => cell.toLowerCase()) : [];
		const column = (row: string[], ...names: string[]) => {
			for (const name of names) {
				const index = header.indexOf(name);
				if (index >= 0 && row[index]) return row[index];
			}
			return undefined;
		};
		for (const line of rows.slice(2)) {
			if (sources.length >= limit) break;
			const row = tableCells(line);
			const titleCell = column(row, "title") ?? "";
			const link = MARKDOWN_LINK.exec(titleCell);
			const url = httpUrl(link?.[2]) ?? httpUrl(column(row, "link", "patent link"));
			const title = text(link ? link[1] : titleCell, 300);
			if (!url || !title) continue;
			const date = column(row, "iso date", "publication date", "date");
			pushSource(sources, seen, {
				title,
				url,
				snippet: text(column(row, "snippet")),
				publishedDate: text(date, 100),
				ageSeconds: dateToAgeSeconds(date),
				author: text(column(row, "source name", "source", "assignee", "inventor"), 200),
			});
		}
	}
	if (sources.length === 0) {
		throw new SearchProviderError(
			provider,
			`SerpApi ${SERPAPI_VERTICAL_ENGINES[provider]} returned no results.`,
			204,
		);
	}
	return { provider, sources, authMode: "bifrost-gateway" };
}

export async function searchSerpApiVertical(id: SerpApiVerticalId, params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildSerpApiVerticalCall(id, params);
	return normalizeSerpApiMarkdown(id, await callGatewayTool(id, call, params), numResults);
}

/**
 * One SerpApi engine as an explicit-only provider: a scholarly, news, patent
 * or forum corpus is a deliberate choice, never a fallback for a general query.
 */
export class SerpApiVerticalProvider extends SearchProvider {
	readonly label: string;

	constructor(readonly id: SerpApiVerticalId) {
		super();
		this.label = getSearchProviderLabel(id);
	}

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchSerpApiVertical(this.id, params);
	}
}

// --------------------------------------------------------------------------
// SerpApi YouTube transcript — the query names a video
// --------------------------------------------------------------------------

export async function searchYouTubeTranscript(params: SearchParams): Promise<SearchResponse> {
	const videoId = youtubeVideoId(params.query);
	if (!videoId) {
		throw new SearchProviderError(
			"serpapi-transcript",
			"serpapi-transcript takes a YouTube video URL or 11-character video id as the query.",
			400,
		);
	}
	const transcript = await asProviderCall("serpapi-transcript", () =>
		fetchYouTubeTranscript(videoId, { signal: params.signal, timeoutMs: params.timeoutMs, fetch: params.fetch }),
	);
	return {
		provider: "serpapi-transcript",
		answer: renderYouTubeTranscript(transcript),
		sources: [
			{ title: transcript.title ?? `YouTube video ${videoId}`, url: transcript.url, author: transcript.channel },
		],
		authMode: "bifrost-gateway",
	};
}

/** Timestamped transcript of one YouTube video. Explicit-only: the query is a video, not a search. */
export class YouTubeTranscriptProvider extends SearchProvider {
	readonly id = "serpapi-transcript";
	readonly label = "YouTube Transcript (SerpApi)";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchYouTubeTranscript(params);
	}
}

// --------------------------------------------------------------------------
// X (Twitter) — Grok's native x_search
// --------------------------------------------------------------------------

const X_DEFAULT_COUNT = 8;
/** The upstream tool rejects counts above 10 and times out on heavy queries. */
const X_MAX_COUNT = 10;

/** x_search consumes natural language; operators would be taken literally. */
const X_QUERY_SYNTAX: QuerySyntax = {
	phrases: true,
	negation: true,
	or: true,
	inUrl: false,
	inTitle: false,
	filetype: false,
	dateRange: false,
};

const X_RECENCY_DAYS: Record<"day" | "week" | "month" | "year", number> = {
	day: 1,
	week: 7,
	month: 31,
	year: 365,
};

export function buildXCall(params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, X_QUERY_SYNTAX) : params.query;
	const recencyStart = params.recency
		? new Date(Date.now() - X_RECENCY_DAYS[params.recency] * 86_400_000).toISOString().slice(0, 10)
		: undefined;
	const count = Math.floor(clampNumResults(params.numSearchResults ?? params.limit, X_DEFAULT_COUNT, X_MAX_COUNT));
	return {
		numResults: count,
		call: {
			server: "X_Tools",
			tool: "xai_x_search",
			args: { query, count, since: parsed.after ?? recencyStart, until: parsed.before ?? undefined },
		},
	};
}

/** `xai_x_search` answers with prose; its failures arrive as prose too. */
const X_UPSTREAM_ERROR = /^xAI API error (\d{3}):\s*(.*)$/s;

/** Post permalinks cited in the summary, in first-seen order. */
function extractXSources(summary: string, limit: number): SearchSource[] {
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	const markdownLinks = summary.matchAll(/\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/g);
	for (const match of markdownLinks) {
		const url = httpUrl(match[2]);
		const title = text(match[1], 300);
		if (!url || !title || sources.length >= limit) continue;
		pushSource(sources, seen, { title, url });
	}
	if (sources.length < limit) {
		for (const match of summary.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
			const url = httpUrl(match[0].replace(/[.,;:]+$/, ""));
			if (!url || sources.length >= limit) continue;
			let label: string;
			try {
				const parsed = new URL(url);
				label = `${parsed.hostname.replace(/^www\./, "")}${parsed.pathname}`;
			} catch {
				label = url;
			}
			pushSource(sources, seen, { title: label.slice(0, 300), url });
		}
	}
	return sources;
}

export function normalizeXResponse(value: unknown, limit: number): SearchResponse {
	const summary = typeof value === "string" ? value.trim() : text(asRecord(value)?.text ?? "");
	if (!summary) {
		throw new SearchProviderError("x", "X search returned no content.", 204);
	}
	const upstreamError = X_UPSTREAM_ERROR.exec(summary);
	if (upstreamError) {
		const status = Number.parseInt(upstreamError[1], 10);
		const detail = upstreamError[2]?.trim().slice(0, 300) || "upstream error";
		throw (
			classifyProviderHttpError("x", status, detail) ??
			new SearchProviderError("x", `X search failed (${status}): ${detail}`, status)
		);
	}
	return {
		provider: "x",
		answer: summary,
		sources: extractXSources(summary, limit),
		authMode: "bifrost-gateway",
	};
}

export async function searchX(params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildXCall(params);
	return normalizeXResponse(await callGatewayTool("x", call, params), numResults);
}

/**
 * Real-time X (Twitter) posts. Explicit-only: social chatter is a deliberate
 * choice, never a fallback for a general web query.
 */
export class XProvider extends SearchProvider {
	readonly id = "x";
	readonly label = "X (Twitter)";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchX(params);
	}
}

// --------------------------------------------------------------------------
// Grok — Grok's native web_search, summarized with sources
// --------------------------------------------------------------------------

const GROK_DEFAULT_COUNT = 8;
const GROK_MAX_COUNT = 20;

/** Like x_search, `xai_web_search` consumes natural language. */
const GROK_QUERY_SYNTAX: QuerySyntax = X_QUERY_SYNTAX;

export function buildGrokCall(params: SearchParams): PlannedSearch {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, GROK_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, GROK_DEFAULT_COUNT, GROK_MAX_COUNT),
	);
	// The tool takes the query alone; recency has to ride inside it.
	return { numResults, call: { server: "X_Tools", tool: "xai_web_search", args: { query } } };
}

export function normalizeGrokResponse(value: unknown, limit: number): SearchResponse {
	const summary = typeof value === "string" ? value.trim() : text(asRecord(value)?.text ?? "");
	if (!summary) {
		throw new SearchProviderError("grok", "Grok web search returned no content.", 204);
	}
	const upstreamError = X_UPSTREAM_ERROR.exec(summary);
	if (upstreamError) {
		const status = Number.parseInt(upstreamError[1], 10);
		const detail = upstreamError[2]?.trim().slice(0, 300) || "upstream error";
		throw (
			classifyProviderHttpError("grok", status, detail) ??
			new SearchProviderError("grok", `Grok web search failed (${status}): ${detail}`, status)
		);
	}
	return {
		provider: "grok",
		answer: summary,
		sources: extractXSources(summary, limit),
		authMode: "bifrost-gateway",
	};
}

export async function searchGrok(params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildGrokCall(params);
	return normalizeGrokResponse(await callGatewayTool("grok", call, params), numResults);
}

/**
 * Grok's own web search through the gateway: a synthesized answer with
 * citations rather than a ranked link list.
 *
 * Explicit-only, for two reasons. It reaches the same xAI account as the
 * native `xai` provider — which calls Grok search over the Responses API
 * instead of this gateway pipe — so letting both into the auto chain would
 * spend two hops on one credential's state. And that credential is a metered
 * Grok Build balance: when it is empty every call is a wasted hop, so the
 * chain should reach this engine only when the caller names it.
 */
export class GrokProvider extends SearchProvider {
	readonly id = "grok";
	readonly label = "Grok Web";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchGrok(params);
	}
}

// --------------------------------------------------------------------------
// Context7 — current library documentation, explicit-only
// --------------------------------------------------------------------------

const CONTEXT7_DEFAULT_COUNT = 5;
const CONTEXT7_MAX_COUNT = 10;

/** Context7 indexes library documentation, not the open web: the resolver takes the query as a library name. */
export function buildContext7ResolveCall(params: SearchParams): GatewayToolCall {
	return { server: "Context7", tool: "resolve_library_id", args: { libraryName: params.query, query: params.query } };
}

export function buildContext7DocsCall(libraryId: string, params: SearchParams): GatewayToolCall {
	return { server: "Context7", tool: "query_docs", args: { libraryId, query: params.query } };
}

/** The resolver lists candidate libraries; the first `Context7-compatible library ID:` is the best match. */
export function parseContext7LibraryId(value: unknown): string | undefined {
	return typeof value === "string" ? /Context7-compatible library ID:\s*(\S+)/.exec(value)?.[1] : undefined;
}

/** `query_docs` answers `### <title>` sections, each with a `Source: <url>` line followed by its passage. */
export function normalizeContext7Docs(value: unknown, limit: number): SearchResponse {
	const docs = typeof value === "string" ? value : "";
	const sources: SearchSource[] = [];
	for (const section of docs.split(/^### /m).slice(1)) {
		const [heading = "", ...rest] = section.split("\n");
		const sourceLine = rest.find(line => line.startsWith("Source:"));
		const url = httpUrl(sourceLine?.slice("Source:".length).trim());
		if (!url) continue;
		const passage = rest
			.filter(line => line !== sourceLine && !/^-{3,}$/.test(line.trim()))
			.join("\n")
			.trim();
		sources.push({ title: text(heading, 300) ?? url, url, snippet: passage.slice(0, 4_000) || undefined });
		if (sources.length >= limit) break;
	}
	return { provider: "context7", sources, authMode: "bifrost-gateway" };
}

export async function searchContext7(params: SearchParams): Promise<SearchResponse> {
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, CONTEXT7_DEFAULT_COUNT, CONTEXT7_MAX_COUNT),
	);
	const resolved = await callGatewayTool("context7", buildContext7ResolveCall(params), params);
	const libraryId = parseContext7LibraryId(resolved);
	if (!libraryId) {
		const detail = typeof resolved === "string" ? resolved.slice(0, 200) : "";
		throw new SearchProviderError("context7", `Context7 resolved no library for "${params.query}". ${detail}`.trim());
	}
	return normalizeContext7Docs(
		await callGatewayTool("context7", buildContext7DocsCall(libraryId, params), params),
		numResults,
	);
}

/** Explicit-only: Context7 answers library questions, so an open-web query must never reach it through the auto chain. */
export class Context7Provider extends SearchProvider {
	readonly id = "context7";
	readonly label = "Context7";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchContext7(params);
	}
}
