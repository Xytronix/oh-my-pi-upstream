/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { LOOKUP_PROVIDER_IDS } from "./lookup/types";

// Exa
export const cfgExaEnabled = register({
	id: "exa.enabled",
	type: "boolean",
	default: true,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa",
		description: "Enable the Exa web search provider",
	},
});

export const cfgExaSearchMode = register({
	id: "exa.searchMode",
	type: "enum",
	values: ["lite", "full"] as const,
	default: "lite",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa Search Mode",
		description: "How Exa searches with an API key",
		options: [
			{
				value: "lite",
				label: "Lite",
				description: "Low-latency search with query-relevant highlights as snippets",
			},
			{
				value: "full",
				label: "Full",
				description: "Auto search with per-result summaries and a synthesized answer; Exa bills each summary",
			},
		],
	},
});

export const cfgExaSearchDelayMs = register({
	id: "exa.searchDelayMs",
	type: "number",
	default: 1_000,
	ui: {
		tab: "providers",
		group: "Services",
		label: "Exa Search Delay",
		description: "Minimum delay between Exa web search requests in milliseconds; set 0 to disable pacing",
	},
});

// Perplexity
export const cfgPerplexitySearchMode = register({
	id: "perplexity.searchMode",
	type: "enum",
	values: ["fast", "standard", "agent"] as const,
	default: "fast",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Perplexity Search Mode",
		description: "How Perplexity searches with an API key; OAuth, cookie and gateway searches are unaffected",
		options: [
			{
				value: "fast",
				label: "Fast",
				description: "Search API with search_type fast: ranked results with snippets, lowest latency and price",
			},
			{
				value: "standard",
				label: "Standard",
				description: "Search API default web search: ranked results with snippets",
			},
			{
				value: "agent",
				label: "Agent",
				description: "Agent API: a model searches and writes a cited answer; billed per token and search",
			},
		],
	},
});

// SearXNG
export const cfgSearxngEndpoint = register({
	id: "searxng.endpoint",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_ENDPOINT", fallback: "blank" },
	ui: {
		tab: "providers",
		group: "Services",
		label: "SearXNG Endpoint",
		description: "Base URL of a self-hosted SearXNG instance used for web search",
	},
});

export const cfgSearxngToken = register({
	id: "searxng.token",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_TOKEN", fallback: "blank" },
	credential: true,
});

export const cfgSearxngBasicUsername = register({
	id: "searxng.basicUsername",
	type: "string",
	default: undefined,
	// An empty username/password is a valid RFC 7617 credential, so blank text is kept.
	env: { name: "SEARXNG_BASIC_USERNAME", parse: raw => raw, fallback: true },
});

export const cfgSearxngBasicPassword = register({
	id: "searxng.basicPassword",
	type: "string",
	default: undefined,
	env: { name: "SEARXNG_BASIC_PASSWORD", parse: raw => raw, fallback: true },
	credential: true,
});

export const cfgSearxngCategories = register({ id: "searxng.categories", type: "string", default: undefined });

export const cfgSearxngEngines = register({ id: "searxng.engines", type: "string", default: undefined });

export const cfgSearxngLanguage = register({ id: "searxng.language", type: "string", default: undefined });

export const cfgSearxngSafesearch = register({ id: "searxng.safesearch", type: "number", default: undefined });

// Academic papers (`papers` web_search provider)
export const cfgPapersSources = register({
	id: "papers.sources",
	type: "string",
	default: undefined,
	env: { name: "PAPERS_SOURCES", fallback: "blank" },
	ui: {
		tab: "providers",
		group: "Services",
		label: "Paper Search Indexes",
		description:
			"Comma-separated scholarly indexes the papers search provider queries: openalex, semantic, europepmc, crossref, scholar, core (default: all six, in that ranking order; scholar needs the Bifrost gateway, core needs CORE_API_KEY)",
	},
});

export const cfgPapersEmail = register({
	id: "papers.email",
	type: "string",
	default: undefined,
	env: { name: "PAPERS_EMAIL", fallback: "blank" },
	ui: {
		tab: "providers",
		group: "Services",
		label: "Paper Search Contact Email",
		description: "Your contact address, sent to Crossref and OpenAlex to use their polite pools",
	},
});

// Brave
export const cfgBraveSearchMode = register({
	id: "brave.searchMode",
	type: "enum",
	values: ["web", "llm-context"] as const,
	default: "web",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Brave Gateway Search Mode",
		description: "Which Brave Search tool answers through the Bifrost gateway when no Brave API key is set",
		options: [
			{ value: "web", label: "Web", description: "Brave web search results with extra snippets" },
			{
				value: "llm-context",
				label: "LLM Context",
				description: "Pre-extracted page text per URL as snippets; needs a Brave plan that includes LLM Context",
			},
		],
	},
});

// Lookup
export const cfgLookupProvider = register({
	id: "providers.lookup",
	type: "enum",
	values: ["auto", ...LOOKUP_PROVIDER_IDS] as const,
	default: "auto",
	ui: {
		tab: "providers",
		group: "Services",
		label: "Lookup Provider",
		description: "Backend the lookup tool tries first for the kinds it serves",
		options: [
			{ value: "auto", label: "Auto", description: "First configured backend that serves the kind" },
			{ value: "parallel", label: "Parallel", description: "Requires PARALLEL_API_KEY" },
			{ value: "serpapi", label: "SerpApi", description: "Requires SERPAPI_API_KEY; each lookup spends a search" },
			{
				value: "osm",
				label: "OpenStreetMap",
				description: "Places only; keyless. Uses the public Nominatim instance unless NOMINATIM_URL is set",
			},
		],
	},
});
