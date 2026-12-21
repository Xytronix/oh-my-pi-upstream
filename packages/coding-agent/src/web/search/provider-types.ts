/**
 * Web search response types shared by the coding agent's search providers and
 * the transcript renderer in {@link ./web-search}. Render-free, so provider code
 * can import it without loading UI components.
 */

export const SEARCH_PROVIDER_OPTIONS = [
	{ value: "serpapi", label: "SerpApi", description: "Google/Bing/DuckDuckGo SERP data via the Bifrost MCP gateway" },
	{
		value: "papers",
		label: "Academic Papers",
		description:
			"Scholarly literature merged from OpenAlex, Semantic Scholar, Europe PMC and Crossref; no API key required; explicit selection only",
	},
	{ value: "x", label: "X (Twitter)", description: "Real-time X posts via the Bifrost MCP gateway" },
	{ value: "grok", label: "Grok Web", description: "Grok web search through the Bifrost MCP gateway" },
	{
		value: "context7",
		label: "Context7",
		description: "Library documentation via the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "opera",
		label: "Opera Neon",
		description:
			"Grounded Opera Neon chat answer through the gateway's Opera models; explicit selection only (shares the daily Opera chat quota)",
	},
	{
		value: "serpapi-scholar",
		label: "Google Scholar (SerpApi)",
		description:
			"Google Scholar papers and citations via SerpApi on the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "serpapi-news",
		label: "Google News (SerpApi)",
		description: "Google News articles via SerpApi on the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "serpapi-patents",
		label: "Google Patents (SerpApi)",
		description: "Google Patents via SerpApi on the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "serpapi-forums",
		label: "Google Forums (SerpApi)",
		description:
			"Google's forum vertical (Reddit, Stack Overflow-style threads, GitHub discussions) via SerpApi on the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "serpapi-transcript",
		label: "YouTube Transcript (SerpApi)",
		description:
			"Timestamped transcript of the YouTube video the query names (URL or video id) via SerpApi on the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "brave-news",
		label: "Brave News",
		description: "News articles from Brave Search via the Bifrost MCP gateway; explicit selection only",
	},
	{
		value: "deepwiki",
		label: "DeepWiki",
		description:
			"Answers a question about one GitHub repository from its DeepWiki; name the repo as site:github.com/owner/repo, repo:owner/repo or a leading owner/repo; explicit selection only",
	},
	{
		value: "grepapp",
		label: "grep.app",
		description:
			"Literal code search over public GitHub repositories via grep.app on the Bifrost MCP gateway; the query is a code pattern, narrowed by repo:, path: and lang:; explicit selection only",
	},
	{ value: "auto", label: "Auto", description: "Automatically uses the first configured web-search provider" },
	{
		value: "parallel",
		label: "Parallel",
		description: "Uses API auth when configured; otherwise searches through the keyless public MCP",
	},
	{
		value: "perplexity",
		label: "Perplexity",
		description: "Authenticated search with an anonymous consumer fallback for explicit selection",
	},
	{
		value: "gemini",
		label: "Gemini",
		description: "Google Search grounding via Gemini (uses a Gemini API key or Google AI Ultra)",
	},
	{
		value: "anthropic",
		label: "Anthropic",
		description: "Claude's native web_search tool (uses Anthropic OAuth or ANTHROPIC_API_KEY)",
	},
	{
		value: "codex",
		label: "OpenAI Codex",
		description: "OpenAI's native web_search (uses ChatGPT OAuth via /login openai-codex)",
	},
	{
		value: "openai",
		label: "OpenAI API",
		description:
			"OpenAI Responses API web search billed to your API account (uses OPENAI_API_KEY/registry API key, separate from ChatGPT Codex OAuth)",
	},
	{
		value: "xai",
		label: "xAI",
		description:
			"Grok web search via xAI Responses API (uses SuperGrok/X Premium+ OAuth via /login xai-oauth, or XAI_API_KEY)",
	},
	{
		value: "openrouter",
		label: "OpenRouter",
		description: "OpenRouter web-plugin grounding using the selected model's configured credentials",
	},
	{
		value: "mistral",
		label: "Mistral",
		description: "Mistral Conversations API built-in web_search tool using the selected Mistral model's API key",
	},
	{
		value: "groq",
		label: "Groq",
		description: "Groq server-side browser_search on GPT-OSS models using the selected Groq model's API key",
	},
	{
		value: "moonshot",
		label: "Moonshot",
		description: "Kimi Open Platform Web Search Pro using the selected Moonshot model's API key (MOONSHOT_API_KEY)",
	},
	{
		value: "minimax",
		label: "MiniMax",
		description: "MiniMax Token Plan web search using the selected minimax-code/minimax-code-cn model's key",
	},
	{
		value: "venice",
		label: "Venice",
		description: "Venice web search API (Brave, zero data retention) using the selected Venice model's API key",
	},
	{
		value: "qianfan",
		label: "Qianfan",
		description: "Baidu search on Qianfan (baidu_search_v2) using the selected Qianfan model's API key",
	},
	{ value: "zai", label: "Z.AI", description: "Calls Z.AI webSearchPrime MCP" },
	{ value: "exa", label: "Exa", description: "API via /login exa or EXA_API_KEY; explicit keyless fallback via MCP" },
	{ value: "tinyfish", label: "TinyFish", description: "Requires TINYFISH_API_KEY" },
	{
		value: "keenable",
		label: "Keenable",
		description: "Uses KEENABLE_API_KEY when set; explicit selection falls back to the keyless public endpoint",
	},
	{ value: "sofya", label: "Sofya", description: "Requires SOFYA_API_KEY" },
	{ value: "jina", label: "Jina", description: "Requires JINA_API_KEY" },
	{ value: "kagi", label: "Kagi", description: "Requires KAGI_API_KEY" },
	{
		value: "tavily",
		label: "Tavily",
		description: "Uses TAVILY_API_KEY when set; otherwise searches in Tavily's rate-limited keyless mode",
	},
	{
		value: "firecrawl",
		label: "Firecrawl",
		description: "Uses Firecrawl API when FIRECRAWL_API_KEY is set; falls back to keyless mode",
	},
	{
		value: "firecrawl-dev",
		label: "Firecrawl Developer Index",
		description:
			"GitHub issues, merged PRs, READMEs and curated docs with matched passages, for error messages and library questions; keyless, explicit selection only",
	},
	{
		value: "brave",
		label: "Brave",
		description:
			"Uses BRAVE_API_KEY when set; otherwise searches through the Brave_Search MCP on the Bifrost gateway, including in the automatic chain",
	},
	{ value: "deepseek", label: "DeepSeek", description: "DeepSeek Search API using the configured DeepSeek API key" },
	{
		value: "kimi",
		label: "Kimi",
		description:
			"Kimi Code search (requires a Kimi Code Console key via KIMI_SEARCH_API_KEY/MOONSHOT_SEARCH_API_KEY or /login kimi-code; not MOONSHOT_API_KEY)",
	},
	{ value: "synthetic", label: "Synthetic", description: "Requires SYNTHETIC_API_KEY" },
	{ value: "ollama", label: "Ollama", description: "Requires OLLAMA_CLOUD_API_KEY" },
	{ value: "searxng", label: "SearXNG", description: "Requires SEARXNG_ENDPOINT or searxng.endpoint" },
	{
		value: "startpage",
		label: "Startpage",
		description: "Credential-free scrape of Startpage (Google-backed) results; may be bot-challenged",
	},
	{
		value: "duckduckgo",
		label: "DuckDuckGo",
		description: "Credential-free best-effort fallback; may be bot-challenged on datacenter/shared-egress IPs",
	},
	{
		value: "ecosia",
		label: "Ecosia",
		description: "Credential-free browser-backed scrape of Ecosia (Google-backed) results",
	},
	{
		value: "google",
		label: "Google",
		description: "Credential-free browser-backed fallback; slower and may be bot-challenged",
	},
	{
		value: "mojeek",
		label: "Mojeek",
		description: "Credential-free browser-backed scrape of Mojeek's independent index",
	},
	{
		value: "public",
		label: "Public Web",
		description: "Queries every credential-free engine in parallel and consolidates deduplicated results",
	},
	{
		value: "hackernews",
		label: "Hacker News",
		description: "Hacker News stories and comments via the HN Search API; no API key required",
	},
	{
		value: "sec",
		label: "SEC EDGAR",
		description: "SEC EDGAR filing full text via efts.sec.gov; no API key required",
	},
	{
		value: "gdelt",
		label: "GDELT",
		description: "Worldwide news coverage of the last three months via the GDELT DOC 2.0 API; no API key required",
	},
	{ value: "none", label: "None", description: "Disables web search" },
] as const;

export type SearchProviderId = Exclude<(typeof SEARCH_PROVIDER_OPTIONS)[number]["value"], "auto">;
declare const configuredSearchProviderBrand: unique symbol;
/**
 * Id of a search engine declared in `providers.gatewaySearch`. Branded so only
 * ids the config validator admitted (never a built-in id) flow where a
 * provider id is expected.
 */
export type ConfiguredSearchProviderId = string & { readonly [configuredSearchProviderBrand]: true };
/** Any provider a search can run on: a built-in one or a configured gateway engine. */
export type AnySearchProviderId = SearchProviderId | ConfiguredSearchProviderId;
/** Auto-resolution priority order for pure and explicit provider choices. */
export const SEARCH_PROVIDER_ORDER: readonly Exclude<SearchProviderId, "none">[] = SEARCH_PROVIDER_OPTIONS.flatMap(
	option => (option.value === "auto" || option.value === "none" ? [] : [option.value]),
);
export const SEARCH_PROVIDER_PREFERENCES = ["auto", ...SEARCH_PROVIDER_ORDER] as const;
export function isSearchProviderId(value: string): value is Exclude<SearchProviderId, "none"> {
	return SEARCH_PROVIDER_ORDER.includes(value as Exclude<SearchProviderId, "none">);
}
export function isSearchProviderPreference(value: string): value is (typeof SEARCH_PROVIDER_PREFERENCES)[number] {
	return SEARCH_PROVIDER_PREFERENCES.includes(value as (typeof SEARCH_PROVIDER_PREFERENCES)[number]);
}

export const SEARCH_PROVIDER_LABELS = Object.fromEntries(
	SEARCH_PROVIDER_OPTIONS.flatMap(option => (option.value === "auto" ? [] : [[option.value, option.label] as const])),
) as Record<SearchProviderId, string>;

/** Built-in label for `id`; a configured gateway engine carries its own label and reads as its id here. */
export function getSearchProviderLabel(id: AnySearchProviderId): string {
	return (SEARCH_PROVIDER_LABELS as Readonly<Record<string, string>>)[id] ?? id;
}

export interface SearchSource {
	title: string;
	url: string;
	snippet?: string;
	publishedDate?: string;
	ageSeconds?: number;
	author?: string;
}

export interface SearchCitation {
	url: string;
	title: string;
	citedText?: string;
}

export interface SearchUsage {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	searchRequests?: number;
}

export interface SearchResponse {
	provider: AnySearchProviderId;
	answer?: string;
	sources: SearchSource[];
	citations?: SearchCitation[];
	searchQueries?: string[];
	relatedQuestions?: string[];
	usage?: SearchUsage;
	model?: string;
	requestId?: string;
	authMode?: string;
}
