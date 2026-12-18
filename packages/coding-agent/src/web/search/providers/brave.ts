/**
 * Brave Web Search Provider
 *
 * Calls Brave's web search REST API and maps results into the unified
 * SearchResponse shape used by the web search tool.
 */
import { type ApiKey, type AuthStorage, type FetchImpl, getEnvApiKey, withAuth } from "@oh-my-pi/pi-ai";
import type { SearchResponse, SearchSource } from "../types";
import { SearchProviderError } from "../../../web/search/types";
import type { QuerySyntax, StructuredQuery } from "../query";
import { formatQuery, GOOGLE_QUERY_SYNTAX, parseSearchQuery } from "../query";
import { settings } from "../../../config/settings";
import { cfgBraveSearchMode } from "../../settings";
import { clampNumResults, dateToAgeSeconds } from "../utils";
import type { SearchParams } from "./base";
import { SearchProvider } from "./base";
import { callGatewayTool } from "./bifrost";
import { asArray, asRecord, type GatewayToolCall, resolveGatewayConfig } from "../../gateway/bifrost-mcp";
import { classifyProviderHttpError, readLimitedText, withHardTimeout } from "./utils";

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";
const DEFAULT_NUM_RESULTS = 10;
const MAX_NUM_RESULTS = 20;
const MAX_QUERY_CHARACTERS = 500;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;

const RECENCY_MAP: Record<"day" | "week" | "month" | "year", "pd" | "pw" | "pm" | "py"> = {
	day: "pd",
	week: "pw",
	month: "pm",
	year: "py",
};

/**
 * Brave parses the classic operator set inline (site:, quotes, -, OR…) but
 * date bounds map onto the native `freshness` param, so `before:`/`after:`
 * tokens are stripped from the rebuilt query string.
 */
export const BRAVE_QUERY_SYNTAX: QuerySyntax = { ...GOOGLE_QUERY_SYNTAX, dateRange: false };

/**
 * Freshness param: explicit `after:`/`before:` bounds win over the
 * recency-derived period, rendered as Brave's absolute range
 * `YYYY-MM-DDtoYYYY-MM-DD` with sensible open ends.
 */
function braveFreshness(parsed: StructuredQuery, recency?: keyof typeof RECENCY_MAP): string | undefined {
	if (parsed.after || parsed.before) {
		const start = parsed.after ?? "1970-01-01";
		const end = parsed.before ?? new Date().toISOString().slice(0, 10);
		return `${start}to${end}`;
	}
	return recency ? RECENCY_MAP[recency] : undefined;
}

export interface BraveSearchParams {
	query: string;
	num_results?: number;
	recency?: "day" | "week" | "month" | "year";
	parsedQuery?: StructuredQuery;
	/** Two-letter market code, or `ALL`. */
	country?: string;
	/** Brave search language code, such as `en` or `zh-hans`. */
	search_lang?: string;
	safesearch?: "off" | "moderate" | "strict";
	authStorage: AuthStorage;
	sessionId?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	fetch?: FetchImpl;
}

interface BraveSearchResponse {
	web?: unknown;
}

function normalizeText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value
		.replace(/<[^>]*>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!text) return undefined;
	return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}

function normalizeUrl(value: unknown): string | undefined {
	if (typeof value !== "string" || value.length > 2048) return undefined;
	try {
		const url = new URL(value);
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url.toString();
	} catch {
		return undefined;
	}
}

function webResults(response: BraveSearchResponse): readonly unknown[] {
	if (typeof response.web !== "object" || response.web === null || !("results" in response.web)) return [];
	return Array.isArray(response.web.results) ? response.web.results : [];
}

function buildSnippet(result: object): string | undefined {
	const snippets = new Set<string>();
	const description = normalizeText("description" in result ? result.description : undefined, 8_000);
	if (description) snippets.add(description);

	const extras = "extra_snippets" in result ? result.extra_snippets : undefined;
	if (Array.isArray(extras)) {
		for (const value of extras) {
			const snippet = normalizeText(value, 8_000);
			if (snippet) snippets.add(snippet);
		}
	}

	const combined = [...snippets].join("\n");
	return combined ? (combined.length <= 8_000 ? combined : `${combined.slice(0, 7_999)}…`) : undefined;
}

async function callBraveSearch(
	apiKey: string,
	params: BraveSearchParams,
): Promise<{ response: BraveSearchResponse; requestId?: string }> {
	const numResults = Math.floor(clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS));
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, BRAVE_QUERY_SYNTAX) : params.query;
	if (query.length > MAX_QUERY_CHARACTERS) {
		throw new SearchProviderError(
			"brave",
			`Brave search queries cannot exceed ${MAX_QUERY_CHARACTERS} characters`,
			400,
		);
	}
	const url = new URL(BRAVE_SEARCH_URL);
	url.searchParams.set("q", query);
	url.searchParams.set("count", String(numResults));
	url.searchParams.set("extra_snippets", "true");
	url.searchParams.set("text_decorations", "false");
	url.searchParams.set("safesearch", params.safesearch ?? "moderate");
	if (params.country) url.searchParams.set("country", params.country.toUpperCase());
	if (params.search_lang) url.searchParams.set("search_lang", params.search_lang);
	const freshness = braveFreshness(parsed, params.recency);
	if (freshness) url.searchParams.set("freshness", freshness);

	const fetchImpl = params.fetch ?? fetch;
	const response = await fetchImpl(url, {
		headers: {
			Accept: "application/json",
			"X-Subscription-Token": apiKey,
		},
		signal: withHardTimeout(params.signal, params.timeoutMs),
	});

	if (!response.ok) {
		const errorText = await readLimitedText(response, "brave", MAX_ERROR_BYTES, true);
		const classified = classifyProviderHttpError("brave", response.status, errorText);
		if (classified) throw classified;
		throw new SearchProviderError("brave", `Brave API error (${response.status}): ${errorText}`, response.status);
	}

	const raw = await readLimitedText(response, "brave", MAX_RESPONSE_BYTES);
	let data: BraveSearchResponse;
	try {
		data = JSON.parse(raw) as BraveSearchResponse;
	} catch {
		throw new SearchProviderError("brave", "Brave API returned invalid JSON", 500);
	}
	const requestId = response.headers.get("x-request-id") ?? response.headers.get("request-id") ?? undefined;
	return { response: data, requestId };
}

/** Execute Brave web search. */
export async function searchBrave(params: BraveSearchParams): Promise<SearchResponse> {
	const numResults = Math.floor(clampNumResults(params.num_results, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS));
	const keyOrResolver: ApiKey = params.authStorage.keys.resolver("brave", {
		sessionId: params.sessionId,
	});
	const { response, requestId } = await withAuth(keyOrResolver, key => callBraveSearch(key, params), {
		signal: params.signal,
		missingKeyMessage: 'Brave credentials not found. Set BRAVE_API_KEY or configure an API key for provider "brave".',
	});
	const sources: SearchSource[] = [];

	for (const result of webResults(response)) {
		if (typeof result !== "object" || result === null) continue;
		const url = normalizeUrl("url" in result ? result.url : undefined);
		if (!url) continue;
		const publishedDate = normalizeText("age" in result ? result.age : undefined, 100);
		sources.push({
			title: normalizeText("title" in result ? result.title : undefined, 300) ?? url,
			url,
			snippet: buildSnippet(result),
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
	}

	return {
		provider: "brave",
		sources: sources.slice(0, numResults),
		requestId,
		authMode: "api_key",
	};
}

// --------------------------------------------------------------------------
// Brave through the Bifrost gateway's Brave_Search server (no Brave API key)
// --------------------------------------------------------------------------

/** Which Brave_Search tool answers keyless web searches (`brave.searchMode`). */
export type BraveGatewayMode = "web" | "llm-context";

/** The gateway's Brave tools spell the error as `"<status> <reason>\n<JSON body>"`. */
export interface GatewayHttpError {
	status?: number;
	detail: string;
	code?: string;
}

/** Split a gateway-relayed HTTP error into status, the upstream `detail`, and its `code`. */
export function parseGatewayHttpError(text: string): GatewayHttpError {
	const trimmed = text.trim();
	const match = /^(\d{3})\b([^\n]*)\n?([\s\S]*)$/.exec(trimmed);
	if (!match) return { detail: trimmed.slice(0, 300) };
	const status = Number(match[1]);
	let detail: string | undefined;
	let code: string | undefined;
	try {
		const body = asRecord(JSON.parse(match[3]));
		const error = asRecord(body?.error) ?? body;
		if (typeof error?.detail === "string") detail = error.detail;
		if (typeof error?.code === "string") code = error.code;
	} catch {
		detail = normalizeText(match[3], 300);
	}
	return { status, detail: (detail ?? match[2].trim()) || `HTTP ${status}`, code };
}

/** The failure an upstream error the gateway returned as a successful value stands for. */
function braveGatewayFailure(
	provider: "brave" | "brave-news",
	value: unknown,
	mode?: BraveGatewayMode,
): SearchProviderError {
	const record = asRecord(value);
	const errorText =
		typeof record?.error === "string" ? record.error : typeof value === "string" ? value : JSON.stringify(value);
	const parsed = parseGatewayHttpError(errorText ?? "");
	const status = typeof record?.status === "number" ? record.status : (parsed.status ?? 502);
	const classified = classifyProviderHttpError(provider, status, parsed.detail);
	if (classified) return classified;
	const hint =
		mode === "llm-context" && parsed.code === "OPTION_NOT_IN_PLAN"
			? ' The gateway\'s Brave plan does not include LLM Context; set brave.searchMode to "web".'
			: "";
	return new SearchProviderError(provider, `${provider}: ${status} ${parsed.detail}${hint}`, status);
}

/** Query text, freshness and result count, prepared the same way as the keyed API request. */
function gatewayQueryArgs(params: SearchParams): { query: string; freshness?: string; numResults: number } {
	const parsed = params.parsedQuery ?? parseSearchQuery(params.query);
	const query = parsed.hasDirectives ? formatQuery(parsed, BRAVE_QUERY_SYNTAX) : params.query;
	const numResults = Math.floor(
		clampNumResults(params.numSearchResults ?? params.limit, DEFAULT_NUM_RESULTS, MAX_NUM_RESULTS),
	);
	return { query, freshness: braveFreshness(parsed, params.recency), numResults };
}

export function buildBraveGatewayCall(
	params: SearchParams,
	mode: BraveGatewayMode,
): { call: GatewayToolCall; numResults: number } {
	const { query, freshness, numResults } = gatewayQueryArgs(params);
	if (mode === "llm-context") {
		return {
			call: {
				server: "Brave_Search",
				tool: "brave_llm_context",
				args: { query, count: numResults, maximum_number_of_urls: numResults, freshness },
			},
			numResults,
		};
	}
	return {
		call: {
			server: "Brave_Search",
			tool: "brave_web_search",
			args: { query, count: numResults, extra_snippets: true, safesearch: "moderate", freshness },
		},
		numResults,
	};
}

/** `brave_web_search`: a JSON list of `{title, url, description, extra_snippets}`. */
function normalizeBraveWebResults(value: unknown, numResults: number): SearchResponse {
	if (!Array.isArray(value)) throw braveGatewayFailure("brave", value, "web");
	const sources: SearchSource[] = [];
	for (const result of value as unknown[]) {
		if (typeof result !== "object" || result === null) continue;
		const url = normalizeUrl("url" in result ? result.url : undefined);
		if (!url) continue;
		sources.push({
			title: normalizeText("title" in result ? result.title : undefined, 300) ?? url,
			url,
			snippet: buildSnippet(result),
		});
	}
	return { provider: "brave", sources: sources.slice(0, numResults), authMode: "bifrost-gateway" };
}

/** An ISO date from a `sources[url].age` list (human-readable, ISO and relative strings). */
function isoAge(value: unknown): string | undefined {
	const ages = asArray(value).filter((entry): entry is string => typeof entry === "string");
	return ages.find(age => /^\d{4}-\d{2}-\d{2}/.test(age));
}

/**
 * `brave_llm_context`: `{grounding: {generic: [{url, title, snippets[]}]}, sources: {<url>: {title, age[]}}}`.
 * Each URL's extracted chunks become its snippet.
 */
export function normalizeBraveLlmContext(value: unknown, numResults: number): SearchResponse {
	const record = asRecord(value);
	const grounding = asRecord(record?.grounding);
	if (!grounding) throw braveGatewayFailure("brave", value, "llm-context");
	const metadata = asRecord(record?.sources);
	const sources: SearchSource[] = [];
	for (const entry of asArray(grounding.generic)) {
		const item = asRecord(entry);
		const url = normalizeUrl(item?.url);
		if (!item || !url) continue;
		const meta = asRecord(metadata?.[url] ?? metadata?.[String(item.url)]);
		const chunks = asArray(item.snippets)
			.map(chunk => normalizeText(chunk, 8_000))
			.filter((chunk): chunk is string => chunk !== undefined);
		const joined = chunks.join("\n");
		const publishedDate = isoAge(meta?.age);
		sources.push({
			title: normalizeText(item.title, 300) ?? normalizeText(meta?.title, 300) ?? url,
			url,
			snippet: joined ? (joined.length <= 8_000 ? joined : `${joined.slice(0, 7_999)}…`) : undefined,
			publishedDate,
			ageSeconds: dateToAgeSeconds(publishedDate),
		});
		if (sources.length >= numResults) break;
	}
	return { provider: "brave", sources, authMode: "bifrost-gateway" };
}

async function searchBraveGateway(params: SearchParams): Promise<SearchResponse> {
	const mode = cfgBraveSearchMode.get(settings);
	const { call, numResults } = buildBraveGatewayCall(params, mode);
	const value = await callGatewayTool("brave", call, params);
	return mode === "llm-context"
		? normalizeBraveLlmContext(value, numResults)
		: normalizeBraveWebResults(value, numResults);
}

export function buildBraveNewsCall(params: SearchParams): { call: GatewayToolCall; numResults: number } {
	const { query, freshness, numResults } = gatewayQueryArgs(params);
	return {
		call: {
			server: "Brave_Search",
			tool: "brave_news_search",
			args: { query, count: numResults, extra_snippets: true, safesearch: "moderate", freshness },
		},
		numResults,
	};
}

/** `brave_news_search`: a JSON list of `{title, url, description, age, page_age, extra_snippets?}`. */
export function normalizeBraveNews(value: unknown, numResults: number): SearchResponse {
	if (!Array.isArray(value)) throw braveGatewayFailure("brave-news", value);
	const sources: SearchSource[] = [];
	for (const entry of value as unknown[]) {
		const item = asRecord(entry);
		const url = normalizeUrl(item?.url);
		if (!item || !url) continue;
		const pageAge = normalizeText(item.page_age, 100);
		sources.push({
			title: normalizeText(item.title, 300) ?? url,
			url,
			snippet: buildSnippet(item),
			publishedDate: pageAge ?? normalizeText(item.age, 100),
			ageSeconds: dateToAgeSeconds(pageAge),
		});
		if (sources.length >= numResults) break;
	}
	return { provider: "brave-news", sources, authMode: "bifrost-gateway" };
}

export async function searchBraveNews(params: SearchParams): Promise<SearchResponse> {
	const { call, numResults } = buildBraveNewsCall(params);
	return normalizeBraveNews(await callGatewayTool("brave-news", call, params), numResults);
}

/** Search provider for Brave web search. */
export class BraveProvider extends SearchProvider {
	readonly id = "brave";
	readonly label = "Brave";

	/** A Brave key calls the API; without one, the configured gateway serves Brave in the chain too. */
	isAvailable(authStorage: AuthStorage): boolean {
		return this.#hasKey(authStorage) || resolveGatewayConfig() !== null;
	}

	#hasKey(authStorage: AuthStorage): boolean {
		return authStorage.keys.source("brave") !== undefined || !!getEnvApiKey("brave");
	}

	search(params: SearchParams): Promise<SearchResponse> {
		if (!this.#hasKey(params.authStorage)) return searchBraveGateway(params);
		return searchBrave({
			query: params.query,
			num_results: params.numSearchResults ?? params.limit,
			recency: params.recency,
			parsedQuery: params.parsedQuery,
			authStorage: params.authStorage,
			sessionId: params.sessionId,
			signal: params.signal,
			timeoutMs: params.timeoutMs,
			fetch: params.fetch,
		});
	}
}

/** Brave News through the gateway. Explicit-only: a news vertical, not a general web search. */
export class BraveNewsProvider extends SearchProvider {
	readonly id = "brave-news";
	readonly label = "Brave News";

	isAvailable(_authStorage: AuthStorage): boolean {
		return false;
	}

	override isExplicitlyAvailable(_authStorage: AuthStorage): boolean {
		return resolveGatewayConfig() !== null;
	}

	search(params: SearchParams): Promise<SearchResponse> {
		return searchBraveNews(params);
	}
}
