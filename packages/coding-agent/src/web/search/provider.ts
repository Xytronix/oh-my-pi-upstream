import type { WebSearchGrounding } from "@oh-my-pi/pi-catalog/types";
import type { GatewaySearchEngine } from "./gateway-engines";
import type { SearchProvider } from "./providers/base";
import {
	SEARCH_PROVIDER_ORDER,
	SearchProviderError,
	type SearchProviderId,
	type SearchEngineId,
	getSearchProviderLabel,
} from "./types";
import type { AuthStorage } from "@oh-my-pi/pi-ai";

export type { SearchParams } from "./providers/base";
export { SearchProvider } from "./providers/base";

/**
 * Search-first-use boundary: every provider module (and its HTTP/MCP/browser
 * dependencies) loads only when a search actually selects it, so the ~40
 * provider modules stay out of interactive startup. Instances are memoized
 * per id, matching the previous singleton-per-provider behavior.
 */
type ProviderLoader = () => Promise<SearchProvider>;

type ProviderRegistry<TId extends string> = { [Id in TId]: ProviderLoader };

const PROVIDER_LOADERS: ProviderRegistry<SearchEngineId> = {
	perplexity: () => import("./providers/perplexity").then(m => new m.PerplexityProvider()),
	zai: () => import("./providers/zai").then(m => new m.ZaiProvider()),
	exa: () => import("./providers/exa").then(m => new m.ExaProvider()),
	tinyfish: () => import("./providers/tinyfish").then(m => new m.TinyFishProvider()),
	keenable: () => import("./providers/keenable").then(m => new m.KeenableProvider()),
	sofya: () => import("./providers/sofya").then(m => new m.SofyaProvider()),
	jina: () => import("./providers/jina").then(m => new m.JinaProvider()),
	kagi: () => import("./providers/kagi").then(m => new m.KagiProvider()),
	tavily: () => import("./providers/tavily").then(m => new m.TavilyProvider()),
	firecrawl: () => import("./providers/firecrawl").then(m => new m.FirecrawlProvider()),
	"firecrawl-dev": () => import("./providers/firecrawl").then(m => new m.FirecrawlDeveloperProvider()),
	brave: () => import("./providers/brave").then(m => new m.BraveProvider()),
	"brave-news": () => import("./providers/brave").then(m => new m.BraveNewsProvider()),
	deepwiki: () => import("./providers/code-docs").then(m => new m.DeepWikiProvider()),
	grepapp: () => import("./providers/code-docs").then(m => new m.GrepAppProvider()),
	deepseek: () => import("./providers/deepseek").then(m => new m.DeepSeekProvider()),
	kimi: () => import("./providers/kimi").then(m => new m.KimiProvider()),
	parallel: () => import("./providers/parallel").then(m => new m.ParallelProvider()),
	synthetic: () => import("./providers/synthetic").then(m => new m.SyntheticProvider()),
	ollama: () => import("./providers/ollama").then(m => new m.OllamaProvider()),
	searxng: () => import("./providers/searxng").then(m => new m.SearXNGProvider()),
	duckduckgo: () => import("./providers/duckduckgo").then(m => new m.DuckDuckGoProvider()),
	google: () => import("./providers/google").then(m => new m.GoogleProvider()),
	ecosia: () => import("./providers/ecosia").then(m => new m.EcosiaProvider()),
	startpage: () => import("./providers/startpage").then(m => new m.StartpageProvider()),
	public: () => import("./providers/public").then(m => new m.PublicWebProvider()),
	mojeek: () => import("./providers/mojeek").then(m => new m.MojeekProvider()),
	serpapi: () => import("./providers/bifrost").then(m => new m.SerpApiProvider()),
	papers: () => import("./providers/papers").then(m => new m.PapersProvider()),
	x: () => import("./providers/bifrost").then(m => new m.XProvider()),
	grok: () => import("./providers/bifrost").then(m => new m.GrokProvider()),
	context7: () => import("./providers/bifrost").then(m => new m.Context7Provider()),
	"serpapi-scholar": () => import("./providers/bifrost").then(m => new m.SerpApiVerticalProvider("serpapi-scholar")),
	"serpapi-news": () => import("./providers/bifrost").then(m => new m.SerpApiVerticalProvider("serpapi-news")),
	"serpapi-patents": () => import("./providers/bifrost").then(m => new m.SerpApiVerticalProvider("serpapi-patents")),
	"serpapi-forums": () => import("./providers/bifrost").then(m => new m.SerpApiVerticalProvider("serpapi-forums")),
	"serpapi-transcript": () => import("./providers/bifrost").then(m => new m.YouTubeTranscriptProvider()),
	opera: () => import("./providers/opera").then(m => new m.OperaProvider()),
	hackernews: () => import("./providers/hackernews").then(m => new m.HackerNewsProvider()),
	sec: () => import("./providers/sec").then(m => new m.SecEdgarProvider()),
	gdelt: () => import("./providers/gdelt").then(m => new m.GdeltProvider()),
};

const GROUNDED_PROVIDER_LOADERS: ProviderRegistry<WebSearchGrounding> = {
	gemini: () => import("./providers/gemini").then(m => new m.GeminiProvider()),
	anthropic: () => import("./providers/anthropic").then(m => new m.AnthropicProvider()),
	codex: () => import("./providers/codex").then(m => new m.CodexProvider()),
	xai: () => import("./providers/xai").then(m => new m.XAIProvider()),
	openrouter: () => import("./providers/openrouter").then(m => new m.OpenRouterGroundedProvider()),
	openai: () => import("./providers/openai").then(m => new m.OpenAIProvider()),
	mistral: () => import("./providers/mistral").then(m => new m.MistralGroundedProvider()),
	groq: () => import("./providers/groq").then(m => new m.GroqGroundedProvider()),
	moonshot: () => import("./providers/moonshot").then(m => new m.MoonshotGroundedProvider()),
	minimax: () => import("./providers/minimax").then(m => new m.MiniMaxGroundedProvider()),
	venice: () => import("./providers/venice").then(m => new m.VeniceGroundedProvider()),
	qianfan: () => import("./providers/qianfan").then(m => new m.QianfanGroundedProvider()),
};

const providerInstances = new Map<string, Promise<SearchProvider>>();

/** Memoize `loader` per id; a failed load is forgotten so the next search retries it. */
function loadProvider(id: string, loader: ProviderLoader): Promise<SearchProvider> {
	let instance = providerInstances.get(id);
	if (!instance) {
		const loading = loader();
		providerInstances.set(id, loading);
		loading.catch(() => {
			if (providerInstances.get(id) === loading) providerInstances.delete(id);
		});
		instance = loading;
	}
	return instance;
}

/** One candidate that failed during a search, in attempt order. */
export interface SearchProviderFailure {
	provider: { id: string; label: string };
	error: unknown;
}

/** Format one provider failure for the user-facing fallback summary. */
export function formatSearchProviderFailure(error: unknown, provider: { id: string; label: string }): string {
	if (error instanceof SearchProviderError) {
		if (error.provider === "anthropic" && error.status === 404) {
			return "Anthropic web search returned 404 (model or endpoint not found).";
		}
		if (error.status === 401 || error.status === 403) {
			if (error.provider === "zai") {
				return error.message;
			}
			return `${getSearchProviderLabel(error.provider)} authorization failed (${error.status}). Check API key or base URL.`;
		}
		return error.message;
	}
	if (error instanceof Error) return error.message;
	return `Unknown error from ${provider.label}`;
}

/** Format the ordered provider fallback failures for terminal/tool output. */
export function formatSearchProviderFailures(failures: readonly SearchProviderFailure[]): string {
	return failures.map(f => `${f.provider.id}: ${formatSearchProviderFailure(f.error, f.provider)}`).join("; ");
}

/** Whether `id` names a pure search engine exposed as a `web/<id>` catalog model. */
export function isRegisteredSearchEngine(id: string): id is SearchEngineId {
	return Object.hasOwn(PROVIDER_LOADERS, id);
}

/**
 * Resolve a provider id from a pure engine, a grounded backend, or one of the
 * configured gateway `engines` (`providers.gatewaySearch`).
 */
export function getSearchProvider(id: string, engines: readonly GatewaySearchEngine[] = []): Promise<SearchProvider> {
	if (isRegisteredSearchEngine(id)) return loadProvider(id, PROVIDER_LOADERS[id]);
	if (Object.hasOwn(GROUNDED_PROVIDER_LOADERS, id)) {
		const grounding = id as WebSearchGrounding;
		return loadProvider(`grounded:${grounding}`, GROUNDED_PROVIDER_LOADERS[grounding]);
	}
	const engine = engines.find(candidate => candidate.id === id);
	if (engine) {
		return loadProvider(`gateway:${engine.id}:${engine.fingerprint}`, () =>
			import("./providers/gateway-engine").then(m => m.loadGatewayEngineProvider(engine)),
		);
	}
	return Promise.reject(new Error(`Unknown search provider: ${id}`));
}
type SearchableProviderId = Exclude<SearchProviderId, "none">;

/** Provider fallback order set via settings (default: built-in order). */
let orderedProviderIds: readonly SearchableProviderId[] = SEARCH_PROVIDER_ORDER;
let explicitProviderIds = new Set<SearchableProviderId>();

export function setSearchProviderOrder(providers: readonly SearchableProviderId[]): void {
	const prioritized = new Set(providers.filter(id => SEARCH_PROVIDER_ORDER.includes(id)));
	explicitProviderIds = prioritized;
	orderedProviderIds =
		prioritized.size === 0
			? SEARCH_PROVIDER_ORDER
			: [...prioritized, ...SEARCH_PROVIDER_ORDER.filter(id => !prioritized.has(id))];
}

let excludedProviderIds = new Set<SearchableProviderId>();

export function setExcludedSearchProviders(providers: readonly SearchableProviderId[]): void {
	excludedProviderIds = new Set(providers);
}

export function isSearchProviderExcluded(id: string): boolean {
	return excludedProviderIds.has(id as SearchableProviderId);
}

export interface SearchProviderCandidate {
	id: SearchableProviderId;
	explicit: boolean;
}

export function resolveProviderCandidates(forcedProvider?: SearchableProviderId): SearchProviderCandidate[] {
	const candidates: SearchProviderCandidate[] = [];
	if (forcedProvider !== undefined && !isSearchProviderExcluded(forcedProvider)) {
		candidates.push({ id: forcedProvider, explicit: true });
	}
	for (const id of orderedProviderIds) {
		if (id === forcedProvider || isSearchProviderExcluded(id)) continue;
		candidates.push({ id, explicit: explicitProviderIds.has(id) });
	}
	return candidates;
}

export async function resolveProviderChain(
	authStorage: AuthStorage,
	forcedProvider?: SearchableProviderId,
): Promise<SearchProvider[]> {
	const providers: SearchProvider[] = [];
	for (const candidate of resolveProviderCandidates(forcedProvider)) {
		const provider = await getSearchProvider(candidate.id);
		const available = candidate.explicit
			? await provider.isExplicitlyAvailable(authStorage)
			: await provider.isAvailable(authStorage);
		if (available) providers.push(provider);
	}
	return providers;
}

/** Resolve the grounding backend declared by a selected chat model. */
export function getGroundedSearchProvider(grounding: WebSearchGrounding): Promise<SearchProvider> {
	return loadProvider(`grounded:${grounding}`, GROUNDED_PROVIDER_LOADERS[grounding]);
}
