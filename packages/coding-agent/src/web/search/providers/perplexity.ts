/**
 * Perplexity Web Search Provider
 *
 * Supports four auth modes:
 * - Cookies (`PERPLEXITY_COOKIES`) via `www.perplexity.ai/rest/sse/perplexity_ask`
 * - OAuth/session bearer via `AuthStorage` and `www.perplexity.ai/rest/sse/perplexity_ask`
 * - API key (`PERPLEXITY_API_KEY`) via the Search API at `api.perplexity.ai/search` (`perplexity.searchMode`
 *   `fast` or `standard`) or the Agent API at `api.perplexity.ai/v1/agent` (`agent`)
 * - Anonymous via `www.perplexity.ai/rest/sse/perplexity_ask`
 */

import { type AuthStorage, type FetchImpl, withOAuthAccess } from "@oh-my-pi/pi-ai";
import { $env, asRecord, readSseJson, tryParseJson } from "@oh-my-pi/pi-utils";
import { chromeUserAgent } from "@oh-my-pi/pi-utils/headers";
import { isSettingsInitialized, settings } from "../../../config/settings";
import type { PerplexitySearchResult } from "../../../web/search/types";
import {
	asArray,
	type GatewayToolCall,
	gatewayText,
	httpUrl,
	pushUnique,
	resolveGatewayConfig,
} from "../../gateway/bifrost-mcp";
import { cfgPerplexitySearchMode } from "../../settings";
import type { SearchCitation, SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import { formatQuery, parseSearchQuery, type QuerySyntax, type StructuredQuery } from "../query";
import { dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { callGatewayTool } from "./bifrost";
import { type ApiConfig, getAvailableAuthMethods } from "./perplexity-auth";
import { classifyProviderHttpError, withHardTimeout } from "./utils";

const PERPLEXITY_OAUTH_ASK_URL = "https://www.perplexity.ai/rest/sse/perplexity_ask";
const PERPLEXITY_AGENT_URL = "https://api.perplexity.ai/v1/agent";
const PERPLEXITY_SEARCH_URL = "https://api.perplexity.ai/search";
/** Search API `max_results` default and its upper bound for `web` and `fast` searches. */
const DEFAULT_SEARCH_API_RESULTS = 10;
const PERPLEXITY_SEARCH_API_MAX_RESULTS = 20;

const DEFAULT_MAX_TOKENS = 8192;
const DEFAULT_TEMPERATURE = 0.2;
const DEFAULT_NUM_SEARCH_RESULTS = 20;
/** Upper bound of the Agent API `web_search` tool's `max_results`. */
const PERPLEXITY_MAX_SEARCH_RESULTS = 50;
/**
 * Effort level replacing the `search_type: "pro"` Pro Search the retired chat
 * completions request asked for; the migration guide maps `"pro"` to `low`.
 */
const DEFAULT_PERPLEXITY_EFFORT = "low";
/** Agent API effort levels, as `name`, `name@latest`, or `name@<version>`. */
const PERPLEXITY_EFFORT_PATTERN = /^(?:fast|low|medium|high|xhigh|ultra)(?:@\S+)?$/;
/** Agent API `provider/model` ids (e.g. `openai/gpt-5.6-terra`), sent as `model`. */
const PERPLEXITY_PROVIDER_MODEL_PATTERN = /^[^\s/]+\/\S+$/;
/**
 * Sonar chat-completions models (retired 2026-09-27) mapped onto the effort
 * levels Perplexity's migration guide suggests for each.
 */
const SONAR_MODEL_EFFORTS: Record<string, string> = {
	sonar: "fast",
	"sonar-pro": "fast",
	"sonar-reasoning-pro": "low",
	"sonar-deep-research": "high",
};
const OAUTH_API_VERSION = "2.18";
const OAUTH_USER_AGENT = "Perplexity/641 CFNetwork/1568 Darwin/25.2.0";

/**
 * Query-string operators Perplexity's search backend tolerates as text signal.
 * `site:`/date/`lang:` directives are excluded: they map onto native request
 * fields (`search_domain_filter`, `search_*_date_filter`,
 * `search_language_filter`) and must be stripped from the query so the engine
 * is not double-constrained.
 */
const PERPLEXITY_QUERY_SYNTAX: QuerySyntax = {
	phrases: true,
	negation: true,
	or: true,
	inUrl: true,
	inTitle: true,
	filetype: true,
};

/** Native Perplexity search filters derived from parsed query directives. */
interface PerplexityNativeFilters {
	/** Query rebuilt without natively-mapped directives. */
	query: string;
	/** `search_domain_filter`: allow entries as bare hosts, deny entries as `-host`. */
	domainFilter?: string[];
	/** `search_after_date_filter`, `%m/%d/%Y`. */
	afterDate?: string;
	/** `search_before_date_filter`, `%m/%d/%Y`. */
	beforeDate?: string;
	/** `search_language_filter`: ISO 639-1 two-letter codes. */
	languageFilter?: string[];
}

/**
 * Bare host of a `site:` value (`github.com/anthropics` → `github.com`);
 * Perplexity's domain filter takes hosts only, the path part is enforced by
 * the central lenient post-filter.
 */
function siteHost(site: string): string {
	const slash = site.indexOf("/");
	return slash === -1 ? site : site.slice(0, slash);
}

/** ISO `YYYY-MM-DD` → Perplexity's documented `%m/%d/%Y` date-filter format (e.g. `3/1/2025`). */
function toPerplexityDate(iso: string): string {
	const [year, month, day] = iso.split("-");
	return `${Number(month)}/${Number(day)}/${year}`;
}

/** Map parsed query directives onto native Perplexity search filters. */
function buildNativeFilters(parsed: StructuredQuery, rawQuery: string): PerplexityNativeFilters {
	if (!parsed.hasDirectives) return { query: rawQuery };
	// Allow + deny share one array; the API caps it at 20 entries.
	const domains = [
		...new Set([...parsed.sites.map(siteHost), ...parsed.excludedSites.map(site => `-${siteHost(site)}`)]),
	].slice(0, 20);
	// search_language_filter takes ISO 639-1 two-letter codes; pass `en-us` as
	// `en`, and leave anything else to the central post-filter.
	const langCode = parsed.lang ? /^([a-z]{2})(?:[-_]|$)/.exec(parsed.lang)?.[1] : undefined;
	return {
		query: formatQuery(parsed, PERPLEXITY_QUERY_SYNTAX),
		domainFilter: domains.length > 0 ? domains : undefined,
		afterDate: parsed.after ? toPerplexityDate(parsed.after) : undefined,
		beforeDate: parsed.before ? toPerplexityDate(parsed.before) : undefined,
		languageFilter: langCode ? [langCode] : undefined,
	};
}

interface PerplexityOAuthStreamMarkdownBlock {
	answer?: string;
	chunks?: string[];
	chunk_starting_offset?: number;
}
interface PerplexityOAuthStreamWebResult {
	name?: string;
	url?: string;
	snippet?: string;
	timestamp?: string;
}

interface PerplexityOAuthStreamWebResultBlock {
	web_results?: PerplexityOAuthStreamWebResult[];
}

interface PerplexityOAuthStreamBlock {
	intended_usage?: string;
	markdown_block?: PerplexityOAuthStreamMarkdownBlock;
	web_result_block?: PerplexityOAuthStreamWebResultBlock;
}

interface PerplexityOAuthStreamSource {
	title?: string;
	url?: string;
	snippet?: string;
	date?: string;
}

interface PerplexityOAuthStreamEvent {
	status?: string;
	final?: boolean;
	text?: string;
	blocks?: PerplexityOAuthStreamBlock[];
	sources_list?: PerplexityOAuthStreamSource[];
	error_code?: string;
	error_message?: string;
	display_model?: string;
	user_selected_model?: string;
	uuid?: string;
}

function mergeMarkdownBlock(
	existing: PerplexityOAuthStreamMarkdownBlock | undefined,
	incoming: PerplexityOAuthStreamMarkdownBlock,
): PerplexityOAuthStreamMarkdownBlock {
	if (!existing) return { ...incoming };

	const result: PerplexityOAuthStreamMarkdownBlock = { ...existing, ...incoming };
	if (incoming.chunks?.length) {
		const offset = incoming.chunk_starting_offset ?? 0;
		const existingChunks = existing.chunks ?? [];
		result.chunks = offset === 0 ? [...incoming.chunks] : [...existingChunks.slice(0, offset), ...incoming.chunks];
	}

	return result;
}

function mergeBlocks(
	existing: PerplexityOAuthStreamBlock[],
	incoming: PerplexityOAuthStreamBlock[],
): PerplexityOAuthStreamBlock[] {
	const blockMap = new Map<string, PerplexityOAuthStreamBlock>(
		existing
			.filter(block => typeof block.intended_usage === "string" && block.intended_usage.length > 0)
			.map(block => [block.intended_usage as string, block]),
	);

	for (const block of incoming) {
		if (!block.intended_usage) continue;
		const prev = blockMap.get(block.intended_usage);
		if (block.markdown_block) {
			blockMap.set(block.intended_usage, {
				...prev,
				...block,
				markdown_block: mergeMarkdownBlock(prev?.markdown_block, block.markdown_block),
			});
			continue;
		}

		blockMap.set(block.intended_usage, { ...prev, ...block });
	}

	return [...blockMap.values()];
}

function mergeOAuthEventSnapshot(
	existing: PerplexityOAuthStreamEvent,
	incoming: PerplexityOAuthStreamEvent,
): PerplexityOAuthStreamEvent {
	const merged: PerplexityOAuthStreamEvent = { ...existing, ...incoming };
	if (incoming.blocks && incoming.blocks.length > 0) {
		merged.blocks = mergeBlocks(existing.blocks ?? [], incoming.blocks);
	} else {
		merged.blocks = existing.blocks ?? [];
	}

	if (!merged.sources_list && existing.sources_list) {
		merged.sources_list = existing.sources_list;
	}

	return merged;
}

function textFromChunks(value: unknown): string | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	let text = "";
	for (const chunk of value) {
		if (typeof chunk !== "string") return null;
		text += chunk;
	}
	return text.length > 0 ? text : null;
}

function textFromStructuredAnswer(value: unknown): string | null {
	if (!Array.isArray(value)) return null;
	for (const item of value) {
		const record = asRecord(item);
		if (!record) continue;
		const text = record.text;
		if (typeof text === "string" && text.length > 0) return text;
		const chunks = textFromChunks(record.chunks);
		if (chunks) return chunks;
	}
	return null;
}

function answerFromTextPayload(payload: Record<string, unknown>): string | null {
	const structured = textFromStructuredAnswer(payload.structured_answer);
	if (structured) return structured;
	const chunks = textFromChunks(payload.chunks);
	if (chunks) return chunks;
	const answer = payload.answer;
	return typeof answer === "string" && answer.length > 0 ? answer : null;
}

function parseOAuthTextPayload(text: string): Record<string, unknown> | null {
	const parsed = tryParseJson(text);
	const direct = asRecord(parsed);
	if (direct) return direct;
	if (!Array.isArray(parsed)) return null;

	for (const item of parsed) {
		const step = asRecord(item);
		const content = asRecord(step?.content);
		const answer = content?.answer;
		if (typeof answer !== "string" || answer.length === 0) continue;
		const payload = asRecord(tryParseJson(answer));
		if (payload) return payload;
	}
	return null;
}

function parseOAuthTextAnswer(text: string): string {
	const payload = parseOAuthTextPayload(text);
	if (payload) {
		const answer = answerFromTextPayload(payload);
		if (answer) return answer;
	}

	const parsed = tryParseJson(text);
	if (!Array.isArray(parsed)) return text;
	for (const item of parsed) {
		const step = asRecord(item);
		const content = asRecord(step?.content);
		const answer = content?.answer;
		if (typeof answer === "string" && answer.length > 0) return answer;
	}
	return text;
}

function sourcesFromTextPayload(text: string | undefined): SearchSource[] {
	if (!text) return [];
	const payload = parseOAuthTextPayload(text);
	const webResults = payload?.web_results;
	if (!Array.isArray(webResults) || webResults.length === 0) return [];

	const sources: SearchSource[] = [];
	for (const value of webResults) {
		const result = asRecord(value);
		if (!result) continue;
		const url = result.url;
		if (typeof url !== "string" || url.length === 0) continue;
		const name = result.name ?? result.title;
		const snippet = result.snippet;
		const timestamp = result.timestamp;
		sources.push({
			title: typeof name === "string" && name.length > 0 ? name : url,
			url,
			snippet: typeof snippet === "string" ? snippet : undefined,
			publishedDate: typeof timestamp === "string" ? timestamp : undefined,
			ageSeconds: dateToAgeSeconds(typeof timestamp === "string" ? timestamp : undefined),
		});
	}
	return sources;
}
export interface PerplexitySearchParams {
	signal?: AbortSignal;
	timeoutMs?: number;
	query: string;
	system_prompt?: string;
	/** Pre-parsed view of `query` from the search pipeline; parsed locally when absent. */
	parsedQuery?: StructuredQuery;
	/**
	 * Direct API knob: an effort level (`fast`…`ultra`, optionally `name@<version>`),
	 * a `provider/model` id, or a retired Sonar model name mapped to its effort level.
	 * Defaults to `PI_PERPLEXITY_API_MODEL`, then the `low` effort level.
	 */
	api_model?: string;
	/**
	 * API-key transport: `fast` (default) and `standard` call the Search API with
	 * `search_type: "fast"` or its default web search and return ranked sources only;
	 * `agent` calls the Agent API for a synthesized, cited answer.
	 */
	search_mode?: PerplexitySearchMode;
	search_recency_filter?: "hour" | "day" | "week" | "month" | "year";
	/** Consumer subscription model preference. Defaults to `PI_PERPLEXITY_MODEL`, then Sonar (`experimental`). */
	subscription_model?: string;
	num_results?: number;
	/** Maximum output tokens. Defaults to 8192. */
	max_tokens?: number;
	/** Sampling temperature (0–1). Lower = more focused/factual. Defaults to 0.2. */
	temperature?: number;
	/** Number of search results to retrieve. Defaults to 20. */
	num_search_results?: number;
	authStorage: AuthStorage;
	sessionId?: string;
	/** Anonymous consumer transport is only admitted for an explicit model candidate. */
	explicit?: boolean;
	fetch?: FetchImpl;
}

export type PerplexitySearchMode = "fast" | "standard" | "agent";

interface PerplexityWebSearchFilters {
	search_domain_filter?: string[];
	search_recency_filter?: PerplexitySearchParams["search_recency_filter"];
	search_after_date_filter?: string;
	search_before_date_filter?: string;
}

/** `POST /search` body. */
interface PerplexitySearchApiRequest extends PerplexityWebSearchFilters {
	query: string;
	max_results: number;
	search_type?: "fast";
	search_language_filter?: string[];
}

interface PerplexityWebSearchTool {
	type: "web_search";
	max_results: number;
	filters?: PerplexityWebSearchFilters;
}

/** `POST /v1/agent` body. Exactly one of `effort` / `model` is set. */
interface PerplexityAgentRequest {
	effort?: string;
	model?: string;
	input: string;
	instructions?: string;
	tools: PerplexityWebSearchTool[];
	max_output_tokens: number;
	temperature: number;
	language_preference: string;
}

/** Resolve the API-key knob into the Agent API's `effort` or `model` field. */
function resolvePerplexityAgentTarget(knob: string | undefined): { effort: string } | { model: string } {
	const value = knob?.trim();
	if (!value) return { effort: DEFAULT_PERPLEXITY_EFFORT };
	const lower = value.toLowerCase();
	if (PERPLEXITY_EFFORT_PATTERN.test(lower)) return { effort: lower };
	if (Object.hasOwn(SONAR_MODEL_EFFORTS, lower)) return { effort: SONAR_MODEL_EFFORTS[lower] };
	if (PERPLEXITY_PROVIDER_MODEL_PATTERN.test(value)) return { model: value };
	throw new SearchProviderError(
		"perplexity",
		`Unsupported Perplexity API model "${value}". Use an effort level (fast, low, medium, high, xhigh, ultra, optionally pinned as name@version), a provider/model id such as openai/gpt-5.6-terra, or a Sonar name (sonar, sonar-pro, sonar-reasoning-pro, sonar-deep-research).`,
		400,
	);
}

function buildWebSearchFilters(
	params: PerplexitySearchParams,
	filters: PerplexityNativeFilters,
): PerplexityWebSearchFilters {
	const searchFilters: PerplexityWebSearchFilters = {};
	if (filters.domainFilter) searchFilters.search_domain_filter = filters.domainFilter;
	if (filters.afterDate) searchFilters.search_after_date_filter = filters.afterDate;
	if (filters.beforeDate) searchFilters.search_before_date_filter = filters.beforeDate;
	// The API rejects search_recency_filter combined with absolute date
	// filters; explicit before:/after: bounds take precedence.
	if (params.search_recency_filter && !filters.afterDate && !filters.beforeDate) {
		searchFilters.search_recency_filter = params.search_recency_filter;
	}
	return searchFilters;
}

/** Build the Search API (`POST /search`) body for the `fast` and `standard` modes. */
function buildPerplexitySearchApiRequest(
	params: PerplexitySearchParams,
	filters: PerplexityNativeFilters,
	mode: "fast" | "standard",
): PerplexitySearchApiRequest {
	const wanted = params.num_search_results ?? params.num_results ?? DEFAULT_SEARCH_API_RESULTS;
	const request: PerplexitySearchApiRequest = {
		query: filters.query,
		max_results: Math.max(1, Math.min(Math.trunc(wanted), PERPLEXITY_SEARCH_API_MAX_RESULTS)),
		...buildWebSearchFilters(params, filters),
	};
	if (mode === "fast") request.search_type = "fast";
	if (filters.languageFilter) request.search_language_filter = filters.languageFilter;
	return request;
}

function buildPerplexityAgentRequest(
	params: PerplexitySearchParams,
	filters: PerplexityNativeFilters,
): PerplexityAgentRequest {
	const searchFilters = buildWebSearchFilters(params, filters);
	// Effort levels enable web search implicitly; an explicit model searches
	// only through this tool, so it is always sent.
	const webSearch: PerplexityWebSearchTool = {
		type: "web_search",
		max_results: Math.min(params.num_search_results ?? DEFAULT_NUM_SEARCH_RESULTS, PERPLEXITY_MAX_SEARCH_RESULTS),
	};
	if (Object.keys(searchFilters).length > 0) webSearch.filters = searchFilters;

	const request: PerplexityAgentRequest = {
		...resolvePerplexityAgentTarget(params.api_model?.trim() || $env.PI_PERPLEXITY_API_MODEL),
		input: filters.query,
		tools: [webSearch],
		max_output_tokens: params.max_tokens ?? DEFAULT_MAX_TOKENS,
		temperature: params.temperature ?? DEFAULT_TEMPERATURE,
		language_preference: "en",
	};
	if (params.system_prompt) request.instructions = params.system_prompt;
	return request;
}

/** `error.message` from a JSON error body, else the trimmed raw text. */
function perplexityErrorMessage(text: string): string {
	const message = asRecord(asRecord(tryParseJson(text))?.error)?.message;
	return typeof message === "string" && message.length > 0 ? message : text.trim();
}

/** POST a JSON body to a Perplexity API endpoint with an API key; returns the parsed JSON response. */
async function postPerplexityApi(
	url: string,
	config: ApiConfig,
	body: unknown,
	fetchImpl: FetchImpl | undefined,
	signal?: AbortSignal,
	timeoutMs?: number,
): Promise<unknown> {
	const response = await (fetchImpl ?? fetch)(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey}`,
		},
		body: JSON.stringify(body),
		signal: withHardTimeout(signal, timeoutMs),
	});
	const text = await response.text();
	if (!response.ok) {
		const classified = classifyProviderHttpError("perplexity", response.status, text);
		if (classified) throw classified;
		const message = perplexityErrorMessage(text) || response.statusText;
		throw new SearchProviderError(
			"perplexity",
			`Perplexity API error (${response.status}): ${message}`,
			response.status,
		);
	}
	return tryParseJson(text);
}

/** Ranked sources from a Search API (`POST /search`) response; the Search API writes no answer. */
function parsePerplexitySearchApiResponse(payload: unknown): SearchResponse {
	const record = asRecord(payload);
	if (!record) {
		throw new SearchProviderError("perplexity", "Perplexity Search API returned a non-JSON response.", 502);
	}
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const result of asArray(record.results).filter(isPerplexitySearchResult)) {
		pushUnique(sources, seen, {
			title: result.title || result.url,
			url: result.url,
			snippet: result.snippet || undefined,
			publishedDate: result.date ?? undefined,
			ageSeconds: dateToAgeSeconds(result.date ?? result.last_updated),
		});
	}
	if (sources.length === 0) {
		throw new SearchProviderError("perplexity", "Perplexity Search API returned no results.", 204);
	}
	return {
		provider: "perplexity",
		sources,
		requestId: typeof record.id === "string" && record.id ? record.id : undefined,
	};
}

function textPartsOf(content: unknown, citations: SearchCitation[], citedUrls: Set<string>): string {
	let text = "";
	for (const entry of asArray(content)) {
		const part = asRecord(entry);
		if (part?.type !== "output_text" || typeof part.text !== "string") continue;
		text += part.text;
		for (const annotationEntry of asArray(part.annotations)) {
			const annotation = asRecord(annotationEntry);
			const url = annotation?.url;
			if (typeof url !== "string" || url.length === 0 || citedUrls.has(url)) continue;
			citedUrls.add(url);
			const title = annotation?.title;
			citations.push({ url, title: typeof title === "string" && title.length > 0 ? title : url });
		}
	}
	return text;
}

function optionalCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function usageFromAgentResponse(value: unknown): SearchResponse["usage"] {
	const usage = asRecord(value);
	if (!usage) return undefined;
	const searchWeb = asRecord(asRecord(usage.tool_calls_details)?.search_web);
	return {
		inputTokens: optionalCount(usage.input_tokens),
		outputTokens: optionalCount(usage.output_tokens),
		totalTokens: optionalCount(usage.total_tokens),
		searchRequests: optionalCount(searchWeb?.invocation),
	};
}

/** Answer, sources, citations, and usage from a non-streaming Agent API response. */
function parsePerplexityAgentResponse(payload: unknown): SearchResponse {
	const record = asRecord(payload);
	if (!record) {
		throw new SearchProviderError("perplexity", "Perplexity Agent API returned a non-JSON response.", 502);
	}
	const runError = asRecord(record.error);
	if (record.status === "failed" || runError) {
		const message = typeof runError?.message === "string" ? runError.message : "run failed";
		const classified = classifyProviderHttpError("perplexity", 502, message);
		if (classified) throw classified;
		throw new SearchProviderError("perplexity", `Perplexity Agent API run failed: ${message}`, 502);
	}

	const searchResults: PerplexitySearchResult[] = [];
	const searchQueries = new Set<string>();
	const citations: SearchCitation[] = [];
	const citedUrls = new Set<string>();
	let messageText = "";
	for (const entry of asArray(record.output)) {
		const item = asRecord(entry);
		if (item?.type === "search_results") {
			searchResults.push(...asArray(item.results).filter(isPerplexitySearchResult));
			for (const query of asArray(item.queries)) {
				if (typeof query === "string" && query.trim().length > 0) searchQueries.add(query);
			}
		} else if (item?.type === "message" && item.role === "assistant") {
			messageText += textPartsOf(item.content, citations, citedUrls);
		}
	}
	const answer = typeof record.output_text === "string" && record.output_text ? record.output_text : messageText;

	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const result of searchResults) {
		pushUnique(sources, seen, {
			title: result.title || result.url,
			url: result.url,
			snippet: result.snippet || undefined,
			publishedDate: result.date ?? undefined,
			ageSeconds: dateToAgeSeconds(result.date),
		});
	}
	for (const citation of citations) {
		pushUnique(sources, seen, { title: citation.title, url: citation.url });
	}
	if (!answer && sources.length === 0) {
		throw new SearchProviderError("perplexity", "Perplexity Agent API returned no answer and no sources.", 204);
	}

	return {
		provider: "perplexity",
		answer: answer || undefined,
		sources,
		citations: citations.length > 0 ? citations : undefined,
		searchQueries: searchQueries.size > 0 ? [...searchQueries] : undefined,
		usage: usageFromAgentResponse(record.usage),
		model: typeof record.model === "string" && record.model ? record.model : undefined,
		requestId: typeof record.id === "string" && record.id ? record.id : undefined,
	};
}

function oauthSourceKey(url: string): string {
	const trimmed = url.trim().replace(/\/$/, "");
	try {
		return new URL(trimmed).href.replace(/\/$/, "");
	} catch {
		return trimmed.toLowerCase();
	}
}

function buildOAuthSources(event: PerplexityOAuthStreamEvent): SearchSource[] {
	const results =
		event.blocks?.find(block => block.intended_usage === "web_results")?.web_result_block?.web_results ?? [];

	if (results.length > 0) {
		return results
			.filter(result => typeof result.url === "string" && result.url.length > 0)
			.map(result => ({
				title: result.name ?? result.url ?? "",
				url: result.url ?? "",
				snippet: result.snippet,
				publishedDate: result.timestamp,
				ageSeconds: dateToAgeSeconds(result.timestamp),
			}));
	}

	const sources = (event.sources_list ?? [])
		.filter(source => typeof source.url === "string" && source.url.length > 0)
		.map(source => ({
			title: source.title ?? source.url ?? "",
			url: source.url ?? "",
			snippet: source.snippet,
			publishedDate: source.date,
			ageSeconds: dateToAgeSeconds(source.date),
		}));
	if (sources.length > 0) return sources;
	return sourcesFromTextPayload(event.text);
}

/** Where a snapshot's answer comes from, resolved without materializing the text. */
type OAuthAnswerSource =
	| { kind: "chunks"; chunks: unknown[] }
	| { kind: "answer"; answer: string }
	| { kind: "text"; text: string };

function resolveOAuthAnswerSource(event: PerplexityOAuthStreamEvent): OAuthAnswerSource | null {
	if (!event.blocks?.length) {
		return typeof event.text === "string" ? { kind: "text", text: event.text } : null;
	}

	const markdownBlock = event.blocks.find(
		block => block.intended_usage?.includes("markdown") && block.markdown_block,
	)?.markdown_block;
	if (markdownBlock) {
		if (Array.isArray(markdownBlock.chunks) && markdownBlock.chunks.length > 0) {
			return { kind: "chunks", chunks: markdownBlock.chunks };
		}
		if (typeof markdownBlock.answer === "string" && markdownBlock.answer.length > 0) {
			return { kind: "answer", answer: markdownBlock.answer };
		}
	}

	const textBlock = event.blocks.find(
		block => block.intended_usage === "ask_text" && block.markdown_block,
	)?.markdown_block;
	if (textBlock) {
		if (Array.isArray(textBlock.chunks) && textBlock.chunks.length > 0) {
			return { kind: "chunks", chunks: textBlock.chunks };
		}
		if (typeof textBlock.answer === "string" && textBlock.answer.length > 0) {
			return { kind: "answer", answer: textBlock.answer };
		}
	}
	if (typeof event.text === "string" && event.text.length > 0) {
		return { kind: "text", text: event.text };
	}
	return null;
}

/** Whether {@link materializeOAuthAnswer} would produce a non-empty answer, without building it. */
function oauthAnswerIsNonEmpty(source: OAuthAnswerSource): boolean {
	switch (source.kind) {
		case "chunks":
			// `join("")` renders null/undefined as "" and everything else via String().
			return source.chunks.some(chunk => chunk != null && String(chunk) !== "");
		case "answer":
			return true;
		case "text":
			// parseOAuthTextAnswer falls back to the raw text, so only "" yields "".
			return source.text.length > 0;
	}
}

function materializeOAuthAnswer(source: OAuthAnswerSource): string {
	switch (source.kind) {
		case "chunks":
			return source.chunks.join("");
		case "answer":
			return source.answer;
		case "text":
			return parseOAuthTextAnswer(source.text);
	}
}

async function callPerplexityAsk(
	auth: { type: "oauth"; token: string } | { type: "cookies"; cookies: string } | { type: "anonymous" },
	params: PerplexitySearchParams,
	filters: PerplexityNativeFilters,
): Promise<{ answer: string; sources: SearchSource[]; model?: string; requestId?: string }> {
	const subscriptionModel = params.subscription_model?.trim() || $env.PI_PERPLEXITY_MODEL?.trim() || "experimental";
	const requestId = crypto.randomUUID();
	// The consumer `perplexity_ask` endpoint is itself a research assistant and
	// has no system-message slot. Prepending the API-style system prompt to the
	// query makes the model read it as a meta-instruction and refuse with
	// "I don't have access to web-search tools in this turn", so ask-endpoint
	// searches send the bare query. (The API-key path sends system_prompt as the
	// Agent API's `instructions`.)
	const effectiveQuery = filters.query;

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		Accept: "text/event-stream",
		Origin: "https://www.perplexity.ai",
		Referer: "https://www.perplexity.ai/",
		"User-Agent": auth.type === "anonymous" ? chromeUserAgent("macos") : OAUTH_USER_AGENT,
		"X-Request-ID": requestId,
	};
	if (auth.type === "oauth") {
		// The ask endpoint authenticates via the next-auth session cookie, NOT a
		// bearer header — a bearer (even a garbage one) is ignored and the request
		// silently falls back to the anonymous free `turbo` model regardless of
		// `model_preference`. The stored OAuth token IS the Perplexity session JWT
		// (the native app injects the same value as this cookie), so sending it as
		// the cookie is what unlocks the account's Pro model selection.
		headers.Cookie = `__Secure-next-auth.session-token=${auth.token}`;
	} else if (auth.type === "cookies") {
		headers.Cookie = auth.cookies;
	}
	if (auth.type !== "anonymous") {
		headers["X-App-ApiClient"] = "default";
		headers["X-App-ApiVersion"] = OAUTH_API_VERSION;
		headers["X-Perplexity-Request-Reason"] = "submit";
	}

	const requestParams: Record<string, unknown> = {
		query_str: effectiveQuery,
		search_focus: "internet",
		mode: "copilot",
		model_preference: subscriptionModel,
		sources: ["web"],
		attachments: [],
		frontend_uuid: crypto.randomUUID(),
		frontend_context_uuid: crypto.randomUUID(),
		version: OAUTH_API_VERSION,
		language: "en-US",
		timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
		// Recency cannot be combined with absolute date filters; explicit
		// before:/after: bounds take precedence.
		search_recency_filter: filters.afterDate || filters.beforeDate ? null : (params.search_recency_filter ?? null),
		is_incognito: true,
		use_schematized_api: true,
		// `true` (the native app's default) lets the backend classifier skip
		// retrieval for queries it deems answerable from memory — the model then
		// runs ungrounded and refuses with "I don't currently have live access".
		// We are a search tool; always retrieve.
		skip_search_enabled: false,
		// Belt and braces with `skip_search_enabled: false`: the web client sets
		// this to force retrieval even when the skip classifier fires.
		always_search_override: true,
		prompt_source: "user",
		source: "default",
		local_search_enabled: false,
		// Declare no tool-approval UI and no local (Comet) browser agent, so the
		// stream never stalls waiting for a confirmation we cannot render.
		should_ask_for_mcp_tool_confirmation: false,
		supports_tool_approval_modal: false,
		force_enable_browser_agent: false,
		is_local_browser_available: false,
		is_local_browser_allowed: false,
	};
	if (auth.type === "anonymous") {
		requestParams.send_back_text_in_streaming_api = true;
	}
	if (filters.domainFilter) requestParams.search_domain_filter = filters.domainFilter;
	if (filters.afterDate) requestParams.search_after_date_filter = filters.afterDate;
	if (filters.beforeDate) requestParams.search_before_date_filter = filters.beforeDate;
	if (filters.languageFilter) requestParams.search_language_filter = filters.languageFilter;

	const requestInit = {
		method: "POST",
		headers,
		body: JSON.stringify({
			query_str: effectiveQuery,
			params: requestParams,
		}),
		signal: withHardTimeout(params.signal, params.timeoutMs),
	};

	// The consumer ask endpoint intermittently drops the socket before sending an
	// HTTP response (#5315). Retry the transport exactly once; once we hold an
	// HTTP response (handled below) the outcome — including non-2xx — is final and
	// never retried, so a real 401/429 is never papered over by a second attempt.
	let response: Response;
	try {
		response = await (params.fetch ?? fetch)(PERPLEXITY_OAUTH_ASK_URL, requestInit);
	} catch (error) {
		if (params.signal?.aborted) throw error;
		response = await (params.fetch ?? fetch)(PERPLEXITY_OAUTH_ASK_URL, requestInit);
	}

	if (!response.ok) {
		const errorText = await response.text();
		const classified = classifyProviderHttpError("perplexity", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError(
			"perplexity",
			`Perplexity ask API error (${response.status}): ${errorText}`,
			response.status,
		);
	}

	if (!response.body) {
		throw new SearchProviderError("perplexity", "Perplexity ask API returned no response body", 500);
	}

	let model: string | undefined;
	let finalRequestId: string | undefined;
	const sourcesByUrl = new Map<string, SearchSource>();
	let mergedEvent: PerplexityOAuthStreamEvent = { blocks: [] };
	// Answer of the latest snapshot that had one; materialized once after the stream.
	let answerSource: OAuthAnswerSource | null = null;
	// buildOAuthSources reads only these snapshot fields; re-run it only when one changes.
	let lastWebResults: unknown;
	let lastSourcesList: unknown;
	let lastText: unknown;

	for await (const event of readSseJson<PerplexityOAuthStreamEvent>(response.body, params.signal)) {
		if (event.error_code) {
			const message = event.error_message ?? event.error_code;
			throw new SearchProviderError("perplexity", `Perplexity ask stream error: ${message}`, 400);
		}

		mergedEvent = mergeOAuthEventSnapshot(mergedEvent, event);

		const snapshotAnswer = resolveOAuthAnswerSource(mergedEvent);
		if (snapshotAnswer && oauthAnswerIsNonEmpty(snapshotAnswer)) {
			answerSource = snapshotAnswer;
		}
		const webResults = mergedEvent.blocks?.find(block => block.intended_usage === "web_results")?.web_result_block
			?.web_results;
		if (
			webResults !== lastWebResults ||
			mergedEvent.sources_list !== lastSourcesList ||
			mergedEvent.text !== lastText
		) {
			lastWebResults = webResults;
			lastSourcesList = mergedEvent.sources_list;
			lastText = mergedEvent.text;
			for (const source of buildOAuthSources(mergedEvent)) {
				sourcesByUrl.set(oauthSourceKey(source.url), source);
			}
		}

		const reportedModel = [mergedEvent.user_selected_model, mergedEvent.display_model].find(
			candidate => candidate && candidate !== "turbo",
		);
		if (reportedModel) model = reportedModel;
		if (mergedEvent.uuid) finalRequestId = mergedEvent.uuid;
		if (mergedEvent.final || mergedEvent.status === "COMPLETED") {
			break;
		}
	}
	const answer = answerSource ? materializeOAuthAnswer(answerSource) : "";

	// A signed-out ask answers HTTP 200 with a short signup-wall message ("Sign
	// up and repeat your request.", localized by the upstream service) and zero
	// sources: anonymous quota exhaustion, or a stored session cookie the service
	// no longer honors (it degrades to signed-out instead of returning 401). A
	// grounded ask (skip_search_enabled false + always_search_override) always
	// returns web_results, so a source-less response is almost always the wall.
	// Either way an unsourced answer is useless, so classify it as a provider
	// failure and let the fallback chain advance, matching the
	// DuckDuckGo/Startpage/Google/SearXNG wall paths. The check is
	// locale-independent (no text match). The signed-in case is not an auth
	// status: a 401 would force-refresh and rotate OAuth credentials on a guess.
	if (sourcesByUrl.size === 0) {
		if (auth.type === "anonymous") {
			throw new SearchProviderError(
				"perplexity",
				"Perplexity anonymous ask returned no sources (likely signup wall or exhausted anonymous quota); sign in with `/login perplexity` or configure another provider.",
				429,
			);
		}
		throw new SearchProviderError(
			"perplexity",
			auth.type === "oauth"
				? "Perplexity ask returned no sources (likely signup wall: the stored session is signed out); re-run `/login perplexity` or configure another provider."
				: "Perplexity ask returned no sources (likely signup wall: `PERPLEXITY_COOKIES` is signed out); refresh the cookies or configure another provider.",
			204,
		);
	}

	return {
		answer,
		sources: [...sourcesByUrl.values()],
		model: model ?? (auth.type === "anonymous" ? mergedEvent.display_model : subscriptionModel),
		requestId: finalRequestId ?? requestId,
	};
}

function isPerplexitySearchResult(value: unknown): value is PerplexitySearchResult {
	const record = asRecord(value);
	return typeof record?.url === "string" && record.url.length > 0;
}

function applySourceLimit(result: SearchResponse, limit?: number): SearchResponse {
	if (limit && result.sources.length > limit) {
		result.sources = result.sources.slice(0, limit);
	}
	return result;
}

/** Execute Perplexity web search */
export async function searchPerplexity(params: PerplexitySearchParams): Promise<SearchResponse> {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const filters = buildNativeFilters(parsed, params.query);

	const authMethods = (
		await getAvailableAuthMethods(params.authStorage, params.sessionId, { signal: params.signal })
	).filter(auth => auth.type !== "anonymous" || params.explicit === true);
	let lastError: unknown;

	for (const auth of authMethods) {
		if (auth.type === "api_key") {
			try {
				const mode = params.search_mode ?? "fast";
				const result =
					mode === "agent"
						? parsePerplexityAgentResponse(
								await postPerplexityApi(
									PERPLEXITY_AGENT_URL,
									auth,
									buildPerplexityAgentRequest(params, filters),
									params.fetch,
									params.signal,
									params.timeoutMs,
								),
							)
						: parsePerplexitySearchApiResponse(
								await postPerplexityApi(
									PERPLEXITY_SEARCH_URL,
									auth,
									buildPerplexitySearchApiRequest(params, filters, mode),
									params.fetch,
									params.signal,
									params.timeoutMs,
								),
							);
				result.authMode = "api_key";
				return applySourceLimit(result, params.num_results);
			} catch (error) {
				if (params.signal?.aborted) throw error;
				lastError = error;
			}
		} else {
			// Use OAuth/cookies/anonymous path
			try {
				const askResult =
					auth.type === "oauth"
						? await withOAuthAccess(
								params.authStorage,
								"perplexity",
								access => callPerplexityAsk({ type: "oauth", token: access.accessToken }, params, filters),
								{ sessionId: params.sessionId, signal: params.signal, seed: auth.access },
							)
						: await callPerplexityAsk(auth, params, filters);
				return applySourceLimit(
					{
						provider: "perplexity",
						answer: askResult.answer || undefined,
						sources: askResult.sources,
						model: askResult.model,
						requestId: askResult.requestId,
						authMode: auth.type === "anonymous" ? "anonymous" : "oauth",
					},
					params.num_results,
				);
			} catch (error) {
				if (params.signal?.aborted) throw error;
				lastError = error;
			}
		}
	}

	if (lastError) throw lastError;
	throw new SearchProviderError("perplexity", "No authentication method available.", 401);
}

/** Perplexity's own search through the gateway's Perplexity_Search server, used when no direct credential is configured. */
export function buildPerplexityGatewayCall(params: SearchParams): GatewayToolCall {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, PERPLEXITY_QUERY_SYNTAX) : params.query;
	return {
		server: "Perplexity_Search",
		tool: "perplexity_search",
		args: { query, sources: ["web"], language: "en-US" },
	};
}

/** A signed-out Perplexity session answers every gateway call with this instead of results. */
const PERPLEXITY_SIGNUP_WALL = /\bsign up\b/i;

/** Ranked `web_results`, or the provider error a signed-out or empty answer amounts to. */
export function normalizePerplexityGatewayResponse(value: unknown, limit?: number): SearchResponse {
	const record = asRecord(value);
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	for (const entry of asArray(record?.web_results)) {
		const item = asRecord(entry);
		const url = httpUrl(item?.url);
		if (!url) continue;
		const publishedDate = gatewayText(item?.date, 100);
		pushUnique(sources, seen, {
			title: gatewayText(item?.title ?? item?.name, 300) ?? new URL(url).hostname,
			url,
			snippet: gatewayText(item?.snippet, 1_000),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}
	if (sources.length === 0) {
		const answer =
			gatewayText(record?.answer, 300) ?? (typeof value === "string" ? gatewayText(value, 300) : undefined);
		if (answer && PERPLEXITY_SIGNUP_WALL.test(answer)) {
			throw new SearchProviderError(
				"perplexity",
				`Perplexity gateway account is signed out: "${answer}". Sign the gateway's Perplexity_Search server in, or configure a Perplexity credential.`,
				401,
			);
		}
		throw new SearchProviderError("perplexity", "Perplexity gateway search returned no results.", 204);
	}
	return applySourceLimit({ provider: "perplexity", sources, authMode: "bifrost-gateway" }, limit);
}

async function searchPerplexityGateway(params: SearchParams): Promise<SearchResponse> {
	const value = await callGatewayTool("perplexity", buildPerplexityGatewayCall(params), params);
	return normalizePerplexityGatewayResponse(value, params.limit);
}

/** Search provider for Perplexity. */
export class PerplexityProvider extends SearchProvider {
	readonly id = "perplexity";
	readonly label = "Perplexity";

	/**
	 * Auto-chain admission. Requires a direct Perplexity credential
	 * (`PERPLEXITY_COOKIES`, OAuth session, or `PERPLEXITY_API_KEY`).
	 *
	 * OpenRouter keys are never borrowed: silently billing OpenRouter's
	 * `perplexity/sonar-pro` surprises users. That path runs only through an
	 * explicit `openrouter/perplexity/…` selector, via OpenRouter grounding.
	 */
	isAvailable(authStorage: AuthStorage): boolean {
		return !!$env.PERPLEXITY_COOKIES?.trim() || authStorage.keys.source("perplexity") !== undefined;
	}

	/**
	 * Perplexity accepts anonymous browser-style ask requests, so explicit
	 * selection always runs. Auto-chain admission stays credential-gated so a
	 * configured provider keeps priority over the gateway and anonymous fallbacks.
	 */
	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return true;
	}

	/** Without a direct credential or the gateway, search runs on the anonymous ask endpoint. */
	override isKeyless(authStorage: AuthStorage): boolean {
		return !this.isAvailable(authStorage) && resolveGatewayConfig() === null;
	}

	/** Without a direct credential, the gateway's Perplexity_Search server answers in place of the anonymous endpoint. */
	search(params: SearchParams): Promise<SearchResponse> {
		if (!this.isAvailable(params.authStorage) && resolveGatewayConfig() !== null) {
			return searchPerplexityGateway(params);
		}
		return searchPerplexity({
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			query: params.query,
			parsedQuery: params.parsedQuery,
			temperature: params.temperature,
			max_tokens: params.maxOutputTokens,
			num_search_results: params.numSearchResults,
			system_prompt: params.systemPrompt,
			search_recency_filter: params.recency,
			authStorage: params.authStorage,
			num_results: params.limit,
			// One-shot callers that run before settings load keep the default mode.
			search_mode: isSettingsInitialized() ? cfgPerplexitySearchMode.get(settings) : cfgPerplexitySearchMode.default,
			sessionId: params.sessionId,
			explicit: params.explicit,
			fetch: params.fetch,
		});
	}
}
