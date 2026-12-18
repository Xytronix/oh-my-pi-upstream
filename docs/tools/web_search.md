# web_search

> Run one web query through the configured search chain and return the first usable answer/sources, with optional citations.

## Source

- Entry: `packages/coding-agent/src/web/search/index.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/web-search.md`
- Key collaborators:
   - `packages/coding-agent/src/web/search/provider.ts` — lazy provider registry; availability chain.
   - `packages/coding-agent/src/web/search/rerank.ts`: reranking of merged fan-out results, with cross-encoders first (Jina `sort_by_relevance` through the Bifrost gateway, then the `rerank` model role or a keyed Voyage `rerank-3-lite`) and the judgment rank endpoint's `search-results` purpose (`packages/coding-agent/src/judgment/rank.ts`) as the fallback.
   - `packages/coding-agent/src/web/search/types.ts` — unified `SearchResponse` / `SearchProviderError` types.
   - `packages/coding-agent/src/ui/tools/web-search.tsx` / `packages/coding-agent/src/web/search/provider-types.ts` — transcript rendering and shared response/provider types.
   - `packages/coding-agent/src/web/search/providers/base.ts` — provider interface and shared params contract.
   - `packages/coding-agent/src/web/search/providers/utils.ts` — credential lookup; source normalization.
   - `packages/coding-agent/src/web/search/providers/browser-headers.ts` — shared Chromium navigation headers for scrape providers.
   - `packages/coding-agent/src/web/search/query.ts` — Google-style query parsing, provider syntax formatting, and lenient result filtering.
   - `packages/coding-agent/src/web/search/providers/browser-page.ts` — shared fetch/headless-browser page loader for scrape providers.
   - `packages/coding-agent/src/web/search/providers/anthropic.ts` — Claude web-search provider.
   - `packages/coding-agent/src/web/search/providers/brave.ts`: Brave Search API adapter, plus the gateway's Brave web, LLM Context and News tools.
   - `packages/coding-agent/src/web/search/providers/code-docs.ts`: DeepWiki and grep.app adapters through the Bifrost gateway.
   - `packages/coding-agent/src/web/search/providers/deepseek.ts` — DeepSeek Search API adapter.
   - `packages/coding-agent/src/web/search/providers/codex.ts` — OpenAI Codex SSE adapter.
   - `packages/coding-agent/src/web/search/providers/openai.ts` — billed OpenAI API Responses adapter, separate from Codex OAuth.
   - `packages/coding-agent/src/web/search/providers/openrouter.ts` — chat-completions grounding through OpenRouter's web plugin.
   - `packages/coding-agent/src/web/search/providers/mistral.ts`: Mistral Conversations API `web_search` grounding.
   - `packages/coding-agent/src/web/search/providers/groq.ts`: Groq `browser_search` grounding for GPT-OSS models.
   - `packages/coding-agent/src/web/search/providers/moonshot.ts`: Kimi Open Platform Web Search Pro grounding.
   - `packages/coding-agent/src/web/search/providers/minimax.ts`: MiniMax Token Plan search grounding.
   - `packages/coding-agent/src/web/search/providers/venice.ts`: Venice search API grounding.
   - `packages/coding-agent/src/web/search/providers/qianfan.ts`: Baidu search on Qianfan grounding.
   - `packages/coding-agent/src/web/search/providers/duckduckgo.ts` — DuckDuckGo HTML frontend scraper.
   - `packages/coding-agent/src/web/search/providers/ecosia.ts` — Ecosia browser-backed scraper.
   - `packages/coding-agent/src/web/search/providers/exa.ts` — Exa API or MCP adapter.
   - `packages/coding-agent/src/web/search/providers/firecrawl.ts` — Firecrawl search adapter.
   - `packages/coding-agent/src/web/search/providers/gemini.ts` — Gemini grounding SSE adapter.
   - `packages/coding-agent/src/web/search/providers/google.ts` — Google browser-backed SERP scraper.
   - `packages/coding-agent/src/web/search/providers/gdelt.ts`: GDELT DOC 2.0 API adapter for worldwide news of the last three months.
   - `packages/coding-agent/src/web/search/providers/hackernews.ts` — Hacker News Search API (Algolia) adapter for HN-scoped queries.
   - `packages/coding-agent/src/web/search/providers/jina.ts` — Jina Reader search adapter.
   - `packages/coding-agent/src/web/search/providers/kagi.ts` — Kagi provider wrapper.
   - `packages/coding-agent/src/web/search/providers/kimi.ts` — Kimi search adapter.
   - `packages/coding-agent/src/web/search/providers/mojeek.ts` — Mojeek browser-backed scraper (independent index).
   - `packages/coding-agent/src/web/search/providers/papers/` — Academic Papers aggregate: OpenAlex, Semantic Scholar, Europe PMC, and Crossref adapters plus the cross-index merge.
   - `packages/coding-agent/src/web/search/providers/parallel.ts` — Parallel provider wrapper.
   - `packages/coding-agent/src/web/search/providers/perplexity.ts` — Perplexity API / OAuth adapter.
   - `packages/coding-agent/src/web/search/providers/public.ts` — Public Web aggregate over all credential-free engines.
   - `packages/coding-agent/src/web/search/providers/searxng.ts` — self-hosted SearXNG adapter.
   - `packages/coding-agent/src/web/search/providers/sec.ts`: SEC EDGAR full-text search adapter for queries scoped to EDGAR filings.
   - `packages/coding-agent/src/web/search/providers/startpage.ts` — Startpage (Google-proxied) form-flow scraper.
   - `packages/coding-agent/src/web/search/providers/synthetic.ts` — Synthetic search adapter.
   - `packages/coding-agent/src/web/search/providers/ollama.ts` — Ollama web search adapter.
   - `packages/coding-agent/src/web/search/providers/tavily.ts` — Tavily search adapter.
   - `packages/coding-agent/src/web/search/providers/serpapi.ts`: SerpApi Google SERP adapter.
   - `packages/coding-agent/src/web/search/providers/tinyfish.ts` — TinyFish search adapter.
   - `packages/coding-agent/src/web/search/providers/keenable.ts` — Keenable search adapter (keyed or keyless public endpoint).
   - `packages/coding-agent/src/web/search/providers/sofya.ts` — Sofya search adapter.
   - `packages/coding-agent/src/web/search/providers/xai.ts` — xAI Responses web and X search adapter.
   - `packages/coding-agent/src/web/search/providers/zai.ts` — Z.AI remote MCP adapter.
   - `packages/coding-agent/src/web/parallel.ts` — Parallel search/extract HTTP client.
   - `packages/coding-agent/src/web/kagi.ts` — Kagi HTTP client.
   - `packages/coding-agent/src/tools/index.ts` — built-in tool registration and enable flag.

## Inputs

| Field                | Type                                   | Required | Description                                                                                                                                                                                                                                                                                                            |
| -------------------- | -------------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `query`              | `string`                               | Yes      | Raw query. The parser recognizes `site:`/`-site:`, `after:`/`before:`, `inurl:`, `intitle:`, `intext:`, `filetype:`, `lang:`/`language:`, quoted phrases, exclusions, `OR`, and directive aliases. Providers map these to native filters or supported syntax; body/language directives are not central source filters. |
| `recency`            | `"day" \| "week" \| "month" \| "year"` | No       | Relative time filter. Implemented by Brave, Brave News, SerpApi (`serpapi` and its news, scholar, patents and forums verticals), DeepSeek, Perplexity, Parallel, Tavily, SearXNG, Kagi, TinyFish, Keenable, Sofya, Firecrawl, DuckDuckGo, Startpage, Google, Mojeek, Hacker News (`created_at_i` lower bound), SEC EDGAR (`startdt` filing-date bound), GDELT (`timespan`), Academic Papers (publication-date lower bound when no `after:`/`before:` bound is given), Qianfan (`page_time` window on Baidu's UTC+8 calendar), xAI (`x_search` `from_date` when no `after:`/`before:` bound is given), and Moonshot (`time_window.start` when no `after:`/`before:` bound is given). Public Web forwards it to its engines; other adapters ignore it. |
| `objective`          | `string`                               | No       | Goal for the search beyond the query: which documents should rank first, which to exclude, and what facts to pull from them. Sent as Exa `objective` (up to 4096 characters), as Parallel `objective` (the query then goes only into `search_queries`), and as TinyFish `purpose`; ignored by other providers. |
| `limit`              | `number`                               | No       | Max results to return. Usually becomes the provider request's result-count parameter when `num_search_results` is absent. TinyFish uses it for paginated fetches before slicing. xAI uses the collapsed value only as a local cap on parsed sources/citations, defaulting to `10` and max `30`.                        |
| `max_tokens`         | `number`                               | No       | Token cap passed through by Anthropic, Gemini, OpenAI Responses, xAI, Groq (as `max_completion_tokens`), and Perplexity API-key mode. Ignored by the other providers.                                                                                                                                                  |
| `temperature`        | `number`                               | No       | Passed through only by Anthropic models that support sampling parameters, Gemini, xAI, Groq, and Perplexity API-key mode. Ignored or omitted by the other provider/model paths.                                                                                                                                        |
| `num_search_results` | `number`                               | No       | Provider-native search breadth or local result cap, usually taking precedence over `limit`. Perplexity API and OpenRouter use it upstream; Anthropic, Gemini, Codex, OpenAI Responses, and xAI cap parsed sources locally. TinyFish uses it as a local cap and paginates. See adapter limits below. |
| `provider`           | `string \| string[]`                   | No       | Provider for this request (`auto` = configured chain), or an array of provider ids (no `auto`) queried in parallel; see [Provider fan-out](#provider-fan-out). Built-in ids plus configured `providers.gatewaySearch` ids. |
| `rerank`             | `boolean`                              | No       | Rerank a fan-out's merged results (Jina or a rerank model first, then the judge). Defaults to `providers.searchRerank.enabled`; ignored unless two or more providers contributed sources. |

The schema does not impose integer, positivity, or range constraints on numeric fields; provider adapters apply their own caps. The built-in tool is read-approved, strict-schema, and discoverable.

## Outputs

The tool returns a single text content block plus structured `details`.

- `content`: `[{ type: "text", text: string }]`
- `details`: `SearchResultDetails` from `packages/coding-agent/src/web/search/types.ts`
   - `response: SearchResponse`
   - `error?: string`
   - `failures?: SearchFailureDetail[]`: the candidates that failed, in chain order, on a fallback answer and on the all-failed result; absent when nothing failed. Each entry is `{ provider, label, reason, status? }`: `provider` is the search provider id (the catalog model id when the provider never loaded), `reason` the flattened, 240-character-capped text the fallback note quotes, and `status` the `SearchProviderError` status when it carries one (`204` marks an answer rejected for having no sources or renderable content)
   - `fanout?: SearchFanoutDetail`: present when the call fanned out to two or more providers: `{ providers, order, judge?, rerankError? }`, where `providers` lists the providers that answered in request order (`response.provider` is the first), `order` is `judge` (reranked) or `merge` (cross-provider consensus order), `judge` names the ranker (`jina-reranker`, a rerank model's `provider/id`, or the judge model the rank endpoint reports), and `rerankError` says why reranking was due but not applied

`text` is produced by `formatForLLM()` in `packages/coding-agent/src/web/search/index.ts`. Notes about relaxed query constraints are emitted first:

- If `response.answer` exists, it is emitted first.
- If sources exist, one entry per source follows (the `## Sources` header with a source count is emitted only when an answer was also produced):
   - `[n] <title> (<formatted age or published date>)`
   - `    <url>`
   - optional snippet line truncated to 240 chars.
- If citations exist, a `## Citations` section follows with URL/title plus optional cited text truncated to 240 chars.
- If related questions exist, a `## Related` bullet list follows.
- If search queries exist, a `Search queries: <n>` section follows, capped to the first 3 queries and 120 chars each.

Failure output is not thrown at the tool boundary when providers are unavailable or provider attempts fail. Instead the tool returns:

- `content[0].text = "Error: ..."`
- `details.response.provider = <last attempted provider> | "none"`
- `details.error = ...`
- `details.failures = [...]`, one entry per failed candidate (absent when no model matched, since nothing ran)

Streaming: none. `WebSearchTool.execute()` forwards its `AbortSignal` into `executeSearch()`, and `executeSearch()` passes it to providers. If the signal is aborted during fallback handling, `throwIfAborted(signal)` rethrows the cancellation instead of returning an `"Error: ..."` text result.

Each provider search transport receives a hard timeout from `providers.webSearchTimeoutSeconds` (default `60`, maximum `300`). When that transport exceeds the ceiling, the automatic chain records the provider failure and advances to the next candidate. The setting is not a whole-chain deadline, and providers may impose shorter upstream, retry, or aggregate limits. Set a positive number of seconds, for example `omp config set providers.webSearchTimeoutSeconds 180` for slower model-backed search.

## Flow

1. `WebSearchTool.execute()` in `packages/coding-agent/src/web/search/index.ts` delegates directly to `executeSearch()`, which sends a single provider selection (a string, a one-id array, or none) through the candidate walk `searchChain()` below, and an array of two or more distinct providers through [Provider fan-out](#provider-fan-out).
2. `searchChain()` builds the candidate pool with `roleCandidatePool("web", …)`: available models the `web` role accepts, i.e. `web/*` search-engine catalog models (kind `search`) and chat models that declare a `webSearch` grounding. It then orders candidates:
   - if `params.provider` names a provider (not `auto`), an excluded provider is refused; otherwise the pool's matching engine or grounding model becomes the single explicit candidate. The gateway engines (`serpapi`, `serpapi-scholar`, `serpapi-news`, `serpapi-patents`, `serpapi-forums`, `serpapi-transcript`, `x`, `grok`, `context7`, `opera`), `papers`, and `firecrawl-dev` are `web/<id>` catalog models outside the role defaults, so they run when named here or listed in the user's `web` chain; each configured `providers.gatewaySearch` engine joins the pool as a `web/<id>` search model the same way, and its id joins the tool's `provider` enum;
   - if the CLI selector is set (`omp q --model <selector>`, passed to `executeSearch()` apart from the tool arguments), that selector resolves to at most one candidate, marked explicit;
   - otherwise `resolveRoleChain("web", …)` (`packages/coding-agent/src/config/model-resolver.ts`) yields the `web` role chain described under [Provider selection](#modes--variants).
3. `web/hosted` expands to the active model's same-provider `webSearchModel` swap when available, then the active model itself, retaining only models with grounding. A failed swap falls through to the active model. An unexpandable placeholder is skipped automatically or fails explicitly. Each remaining candidate lazily loads its search engine or grounding backend (`gemini`, `anthropic`, `codex`, `openai`, `xai`, `openrouter`, `minimax`). Explicit candidates use `isExplicitlyAvailable()`, automatic ones use `isAvailable()`; unavailable explicit candidates record a failure while automatic ones are skipped.
   GPT-5+ models on OpenAI Responses and Codex Responses use `gpt-6-luna` as the same-provider hosted-search swap target. OpenAI healthcare configurations (`*-healthcare`) target themselves instead, so their search reaches the dedicated clinical index.
   If the swap has the active model's provider and id, only the active model is attempted, preserving session-specific configuration even when it is a separate object from the catalog entry.
4. If no candidate was available and none failed, `searchChain()` returns `Error: No web search model configured.` (or `No web search model matches selector "<model>".` when `params.model` was given) with `details.response.provider = "none"`.
5. For each provider in order, `searchChain()` calls `provider.search()` with:
   - `query`,
   - `limit`, `recency`, `temperature`, `maxOutputTokens`, `numSearchResults`,
   - `timeoutMs`, derived from `providers.webSearchTimeoutSeconds`,
   - `systemPrompt` from `packages/coding-agent/src/prompts/system/web-search.md`,
   - the parsed structured query, including recognized directives and date/domain/title/URL/filetype constraints,
   - the candidate's thinking level (a `:<level>` selector suffix such as `openai-codex/gpt-6-luna:xhigh`). Codex and OpenAI API send it as `reasoning.effort`, clamped to the model's supported levels as chat does, and omit the field when the level is unset, `auto`, or `off`. Gemini clamps it the same way to pick an effort-routed wire model id. xAI always sends effort `low`. Other adapters ignore it.
6. After a provider responds, `applyQueryConstraints()` leniently post-filters its sources for constraints not guaranteed upstream. It applies each filterable dimension in turn; any dimension that would eliminate every remaining result is relaxed and a leading `Note: no results matched ...` is emitted. Answer/citation text is not rewritten.
7. Grounded chat responses must contain sources or citations; answer-only completions are rejected with status `204`. Any response with no renderable content is also rejected. The first acceptable response is formatted into one text block.
8. If a provider throws, `searchChain()` records the error and tries the next provider. Fallback within the chain is sequential; only an explicit provider array runs providers in parallel.
9. After all candidates fail, `formatSearchProviderFailure()` normalizes each error:
   - Anthropic `404` becomes `Anthropic web search returned 404 (model or endpoint not found).`
   - `401`/`403` become `<Provider> authorization failed ...` except Z.AI, which preserves its raw message.
   - other `SearchProviderError`s surface `error.message`.
10.   If more than one provider failed, the final message is `All web search providers failed: <provider/error>; ...`; otherwise it is just the normalized last error.

## Provider fan-out

An array-valued `provider` with two or more distinct ids (duplicates collapse; one id behaves exactly like the plain string) queries every listed provider at once. `auto` is not allowed inside the array, and the array is explicit fan-out: no chain fallback applies within it.

1. Each provider runs as its own explicit single-provider `searchChain()` walk, so exclusion (`providers.webSearchExclude`), availability, keyless gating, rate-limit cooldown, the query-constraint pass, and per-provider usage journaling behave as for `provider: "<id>"`. The decision-layer evidence reranker is skipped per provider; ordering happens on the merged list.
2. Every branch has its own deadline: `providers.webSearchTimeoutSeconds` plus one second of grace, raced against the branch, so a provider that ignores its abort signal still cannot hold the call. Cancelling the tool call cancels every branch.
3. A provider that fails, times out, is excluded, or has nothing inside the query's `site:` scope becomes a `Note: <Label> failed: <reason>` line and a `details.failures` entry. The call fails only when every provider fails: `Error: All requested web search providers failed: <id>: <reason>; ...`.
4. Answering providers merge in request order with the Public Web aggregate's logic (`mergeRankedSources()` in `providers/public.ts`): URLs deduplicate by canonical key (lower-cased host without `www.`, no trailing slash, no fragment), rank by how many providers returned them, then by best per-provider rank, then by first appearance; a duplicate keeps its best-ranked title and the longest snippet. Citations deduplicate by the same key, synthesized answers are kept under a `### <Label>` heading each, and search queries and related questions are unioned.
5. With reranking on (`rerank`, default `providers.searchRerank.enabled`) and at least two providers contributing sources, the merged list is ranked by the first stage that scores every result exactly once with a finite score:
   1. Jina `sort_by_relevance` through the Bifrost gateway, when `BIFROST_MCP_ENDPOINT`/`BIFROST_MCP_API_KEY` are set;
   2. the `rerank` model role when `modelRoles.rerank` is set, otherwise any keyed Voyage `rerank-3-lite` catalog row;
   3. the judgment rank endpoint with purpose `search-results`: one item per result whose text is the title, snippet, and URL, the query as the judge's task, and `recency` as context when given. With `providers.searchRerank.url` set, the request goes to that endpoint with the bearer token from `providers.searchRerank.tokenFile` (default `<config root>/judgment-rank.token`); unset, the same endpoint handler runs in-process through this host's `judge` role, so chunking, the judgment cache, usage journaling (into the session ledger), and the judgment privacy gate apply either way.

   All stages share one 4-second budget; each cross-encoder gets a 1.5-second sub-deadline, and the judge gets the remainder (at least 1 second). The judgment privacy gate also applies to rerank models. Results are sorted by score, highest first; equal scores keep merge order.
6. Ranking never fails the search. A transport error, non-200 answer, timeout, or a response that does not score every result exactly once with a finite score (for the judge, in `[0, 1]`) moves on to the next stage. When no stage ranks every result, the merge order stays and the summary note says `rerank unavailable (<reason>), merge order kept` with the judge stage's reason. No score is ever invented.
7. When `num_search_results` or `limit` is given, the final (ranked or merged) list is cut to that many results.
8. Output leads with `Note: merged <N> results from <K> providers (<labels>)`, followed by `, reranked by <model>` when Jina or a rerank model ordered them or `, judge-ranked` when the judge did, then the failure notes, then each provider's own notes prefixed with its label. The transcript header lists the answering providers joined with `+`.

## Modes / Variants

- **Provider selection**
   - Provider choice is the `web` model role. A candidate is a catalog model: `web/<engine>` for a search engine (for example `web/brave`, `web/duckduckgo`), or a chat model whose catalog entry declares a `webSearch` grounding (for example `anthropic/claude-haiku-4-5`, bundled `openai/gpt-6-luna`, or `openai/gpt-5.6-luna`), in which case that model runs the grounded search.
   - **Primary**: `modelRoles.web`. If it is set, its first selector pattern that matches an available model becomes the first candidate and is explicit. If it is unset, the role resolves through the built-in `web` priority list.
   - **Fallbacks**: `retry.fallbackChains.web`. If it is set (even as an empty list), exactly those selectors follow the primary and are explicit. If it is unset, every entry of the built-in `web` priority list that matches an available model follows as a non-explicit candidate. Duplicate models are dropped, and a model listed by any explicit selector stays explicit.
   - **Explicit vs automatic**: explicit candidates use `isExplicitlyAvailable()`, so Perplexity and Public Web can run their unauthenticated paths when you select them. Parallel, Exa, and Firecrawl run their keyless paths in either mode. Automatic candidates use `isAvailable()` and are skipped when their credentials are missing.
   - **Keyless services** (`providers.webKeyless`, default `true`): with it off, `searchChain()` skips every candidate whose `isKeyless()` reports that the search would reach a third party without a credential or endpoint you configured: Parallel, Exa, and Keenable without a key, Firecrawl without a key or self-hosted endpoint, the Firecrawl Developer Index whenever no hosted-usable Firecrawl credential is configured (a key belonging to a self-hosted endpoint is never sent to the hosted index), Perplexity without direct auth or the Bifrost gateway, Academic Papers unless every index in `papers.sources` runs on your credential, and the scraped engines (Startpage, DuckDuckGo, Ecosia, Google, Mojeek, Hacker News, SEC EDGAR, GDELT, Public Web). Parallel with a Stencil credential counts as configured (it searches through Stencil Cloud) until Cloud refuses that credential. This applies to configured `modelRoles.web` / `retry.fallbackChains.web` entries too, including migrated chains; only a per-request selector (`omp q --model web/duckduckgo`) still runs a keyless engine. Hosted search, SearXNG, and credentialed engines are unaffected. When every candidate was skipped this way the tool returns `Error: No configured web search service is available, and providers.webKeyless is off. …`.
   - **Per-request selector**: `SearchQueryParams.model` (`omp q --model web/duckduckgo "…"`) replaces the whole chain with that single explicit candidate.
   - **xAI credential order**: xAI-grounded candidates are reordered among their own slots by provider priority, so an `xai-oauth` login runs before an `xai` API key wherever both appear (unless `modelProviderOrder` says otherwise); other candidates keep their positions.
   - **X-only queries**: without a per-request selector, a query whose `site:` values are all X hosts or that names `from:<handle>` authors moves the chain's xAI-grounded candidates to the front; a chain without one gets `xaiModelChain()`'s default xAI model prepended as an automatic candidate. Without a credentialed xAI-grounded model, the gateway `x` engine (`X_Tools.xai_x_search`) leads instead as an explicit candidate, when the gateway is configured and `x` is not excluded. Only these reach X posts. The rest of the chain still follows. The tool description names these X operators only when one of them can run (`xSearchReachable()`). That check runs once per process, at the first description read with a model registry, so the description and prompt cache stay stable; an xAI login or logout takes effect in the description after a restart (routing itself follows credentials live).
   - **Hacker News-only queries**: without a per-request selector, a query whose `site:` values are all `news.ycombinator.com` (with or without a path) moves `web/hackernews` to the front of the chain, prepending it as an automatic candidate when the chain does not list it. The rest of the chain still follows, so a failed or empty HN search falls back to the configured engines. `web/hackernews` is not in the default chain; other queries reach it only through an explicit role, fallback, or per-request selector.
   - **EDGAR-filings queries**: likewise, a query whose `site:` values are all EDGAR filings (`sec.gov/Archives`, `www.sec.gov/Archives`, or `efts.sec.gov`) moves `web/sec` to the front of the chain (prepending it when the chain does not list it), so filing text is searched through EDGAR full-text search before the configured engines, which still follow. Other `site:sec.gov` queries (rules, releases, bulletins) stay with the configured engines.
   - **Default chain** (the `web` role defaults in `packages/catalog/src/compat/rules/runtime/behavior.kdl`, read via `roleDefaultModels()`): `web/parallel`, `web/hosted`, `web/exa`, `web/firecrawl`, `web/searxng`, `web/startpage`, `web/duckduckgo`, `web/ecosia`, `web/google`, `web/mojeek`, `web/public`. Parallel/Exa/Firecrawl offer keyless paths but use configured credentials when available; hosted search uses the session provider's credential. The chain is not a guarantee of zero billing. Other paid engines/chat providers require explicit role/fallback configuration. Public Web is explicit-only and never runs automatically.
   - **Legacy settings**: on load, `packages/coding-agent/src/config/settings.ts` migrates `providers.webSearch`, `providers.webSearchOrder`, `providers.webSearchExclude`, and `providers.webSearchGeminiModel` into `modelRoles.web` plus `retry.fallbackChains.web`, then deletes the old keys. The migration never overwrites a role or chain that is already set. The migrated chain is the listed providers followed by the default chain, with excluded providers removed; `providers.webSearchGeminiModel` only shapes a listed `gemini` entry.
     Legacy `codex` preferences and order entries resolve to `openai-codex/gpt-6-luna`.
- **Provider timeout**: `providers.webSearchTimeoutSeconds` supplies the hard ceiling for each provider's search transport before the automatic chain advances. It defaults to `60`; invalid non-positive values fall back to that default and values above `300` are capped, while provider-specific upstream or aggregate limits may still be shorter.
- **Provider adapters**
   - **Perplexity** — `packages/coding-agent/src/web/search/providers/perplexity.ts`
      - Availability: tries cookies, stored OAuth, then direct API credentials. Without any of them and with the Bifrost gateway configured, it searches through the gateway's `Perplexity_Search.perplexity_search` (ranked `web_results`, no synthesized answer) instead of the anonymous endpoint; a signed-out gateway session fails as a 401 so the chain advances. Anonymous search is admitted only when no credential method resolves, no gateway is configured, and the candidate is explicit; failed authenticated methods do not append an anonymous attempt. Automatic admission requires direct Perplexity auth. OpenRouter keys are never borrowed; select an `openrouter/perplexity/…` model for OpenRouter grounding.
      - Browser SSO: run `/login perplexity` (or select Perplexity in the setup wizard), then leave the email prompt blank and press Enter, or enter `sso`. Complete sign-in in the dedicated browser window, choosing **Single sign-on (SSO)** for your organization. omp captures and validates the session automatically; no extension, DevTools, cookie copying, or logout from your normal browser is needed.
      - Browser login requires a graphical session on the machine running omp. It uses an isolated Chromium profile and incognito context, preserves sandbox and TLS checks, runs outside Chromium's automation mode (Google sign-in rejects automation-controlled browsers), and closes the browser when login finishes, is cancelled, or reaches the five-minute timeout. Microsoft Edge cannot launch outside automation mode, so when Edge is the resolved browser (including via `PUPPETEER_EXECUTABLE_PATH`) sign-in uses omp's Chrome for Testing download instead. Press Escape in omp to cancel. Profile cleanup uses the existing retry-and-warn behavior if the operating system keeps files locked.
      - The saved session uses the existing Perplexity subscription, including an Enterprise seat; browser SSO does not switch to separately billed API credentials. Sign in again if Perplexity expires or revokes the session. Enter your email address at the same prompt to use the email-code and authenticator-code flow instead.
      - Legacy `ai.perplexity.mac` sessions may still be borrowed before the login prompt. Start omp with `PI_AUTH_NO_BORROW=1` to skip borrowing. Newer Mac app sessions in the restricted Keychain are not borrowed.
      - SDK hosts can provide `OAuthController.onBrowserSession` to return the first non-empty cookie value matching `request.cookieNames`, checked in preference order. The callback returns the value privately; pi-ai validates it without importing browser automation. Hosts without that callback retain the email-code flow. RPC login does not launch a browser.
      - OAuth/cookie/anonymous mode: POSTs to `https://www.perplexity.ai/rest/sse/perplexity_ask`, consumes SSE, merges partial events, extracts answer and source URLs, sets `authMode: "oauth"` (`"anonymous"` for the unauthenticated fallback).
      - API-key mode: `perplexity.searchMode` picks the request. `fast` (default) posts `https://api.perplexity.ai/search` with `search_type: "fast"`; `standard` posts the same endpoint with the default web search type. These Search API modes map `site:`/`-site:` to `search_domain_filter`, `after:`/`before:` to the publication date filters (overriding recency), `recency` to `search_recency_filter`, and `lang:` to `search_language_filter`, request up to 20 results, and return ranked sources only; an empty result list fails so the chain advances.
      - `agent` mode: POSTs `https://api.perplexity.ai/v1/agent` (the Agent API; Sonar Chat Completions support ended 2026-09-27) for a synthesized, cited answer, with `effort` (default `low`) or a `provider/model` `model`, `input`, `instructions`, `tools: [{ type: "web_search", max_results, filters? }]`, `max_output_tokens`, and `temperature`. `PI_PERPLEXITY_API_MODEL` accepts an effort level (`fast|low|medium|high|xhigh|ultra`, optionally `name@version`), a `provider/model` id, or a legacy Sonar name (`sonar`/`sonar-pro` map to `fast`, `sonar-reasoning-pro` to `low`, `sonar-deep-research` to `high`); other names are rejected. Domain/date filters derived from the query go into the `web_search` tool's `filters`; absolute dates take precedence over recency.
      - `num_search_results` controls upstream API breadth only in API-key mode: the Search API's `max_results` (`num_search_results ?? limit ?? 10`, clamped to `1..20`) or the Agent API tool's `max_results`. `limit` is preserved separately as `num_results` and slices returned `sources` after parsing in both auth modes.
      - Output may include `answer`, `sources`, `citations`, `usage`, `model`, `requestId`, `authMode`.
   - **Gemini** — `packages/coding-agent/src/web/search/providers/gemini.ts`
      - Availability: a Google Developer API key or a Google AI Ultra plan login (`google-ai-ultra`).
      - Querying: SSE `streamGenerateContent` with Google Search grounding at the selected model's endpoint. Google AI Ultra models instead stream `interactions:createPerUserQuota` with the `google_search` tool, billed to the plan's monthly allowance; their `url_citation` annotations become sources and citations (offsets are UTF-8 bytes), and refusals carry the plan's own error copy. Developer API and Google AI Ultra auth use the model-registry resolver. HTTP retries use up to four attempts with exponential/server-provided delays capped at five minutes, bounded by the transport signal; on the plan, a 429 for a spent allowance is not retried.
      - Model: the selected `web` candidate (`google/…` chat model). A `google-ai-ultra` session searches on its `webSearchModel`, Gemini 3.5 Flash-Lite.
      - `max_tokens` and `temperature` pass through as `generationConfig.maxOutputTokens` / `generationConfig.temperature`. On the plan, `max_tokens` becomes `generation_config.max_output_tokens`; `temperature` is not sent because the Interactions API has no such field.
      - `limit` and `num_search_results` are collapsed together before dispatch.
      - Output may include `answer`, `sources`, `citations`, `searchQueries`, `usage`, `model`.
   - **Anthropic** — `packages/coding-agent/src/web/search/providers/anthropic.ts`
      - Availability: credentials for the selected model provider, or `ANTHROPIC_SEARCH_API_KEY` when that provider is `anthropic`. The search-specific key is tried first, with registry credentials available for auth retry. Endpoint and configured headers come from the selected model; there is no `ANTHROPIC_SEARCH_BASE_URL` override.
      - Model: the selected `web` candidate.
      - Querying: Claude Messages API with web-search tool enabled.
      - `max_tokens` passes through. `temperature` passes through only for models that support sampling parameters; it is omitted for Opus 4.7+, Sonnet 5+, and Fable/Mythos 5+ because those APIs reject sampling parameters.
      - `num_search_results ?? limit` caps parsed sources locally; no upstream result-count field is sent.
      - Output may include `answer`, `sources`, `citations`, `searchQueries`, `usage.searchRequests`, `model`, `requestId`.
   - **Codex** — `packages/coding-agent/src/web/search/providers/codex.ts`
      - Availability: OAuth credential for `openai-codex` in `agent.db`, or `OPENAI_CODEX_OAUTH_TOKEN` in the environment when no stored row exists; refresh is lazy during search. This uses ChatGPT/Codex OAuth, not OpenAI API billing. Custom model-registry endpoints may instead use a configured API-key/command credential, but official OAuth/env credentials are refused for custom endpoints.
      - Querying: streams the Codex Responses endpoint with hosted `web_search`, `search_context_size: "high"`, and `reasoning.effort` from the candidate's thinking level when one is set. Google-style directives are re-emitted in the query.
      - Model: the selected `web` candidate. A completion without a `web_search_call` is rejected rather than presented as searched content.
      - Ignores `recency`, `max_tokens`, and `temperature`. `num_search_results ?? limit` slices parsed sources locally.
      - Output may include `answer`, `sources`, `usage`, `model`, `requestId`. If the stream has no `url_citation` annotations, the adapter falls back to markdown links and bare URLs from the answer.
   - **OpenAI API** — `packages/coding-agent/src/web/search/providers/openai.ts`
      - Availability: non-OAuth credentials for the selected model provider. It uses the model-registry resolver and explicitly rejects OAuth; it does not borrow `openai-codex` credentials.
      - Querying: sends a non-streaming JSON POST to the selected model's Responses endpoint (`<model.baseUrl>/responses`; the standard OpenAI base URL is `https://api.openai.com/v1`) with hosted `web_search`. `reasoning.effort` comes from the candidate's thinking level when one is set; catalog Pro aliases also send `reasoning.mode`.
      - Model: catalog `openai`-class GPT-5+ models on the `openai-responses` API declare this grounding, including compatible proxy hosts. Models without catalog grounding are not `web` candidates.
      - A generated answer is rejected unless the response includes an actual `web_search_call`. `usage.searchRequests` counts `search` actions, not `open_page` or `find_in_page`, and is omitted when there are none.
      - `site:` hosts map to `filters.allowed_domains`; host-only `-site:` exclusions map to `filters.blocked_domains` (at most 100 each, both sent together); path exclusions such as `-site:quora.com/answers` stay with the central post-filter so they never block a whole host. Other directives are re-emitted in the query. `max_tokens` passes through as `max_output_tokens`. Ignores `recency` and `temperature`.
      - `providers.openaiExternalWebAccess: false` adds `external_web_access: false` to the tool: OpenAI searches only its cached index, without live page fetches; healthcare configurations search only their clinical index. Default `true` omits the field.
      - `num_search_results ?? limit` hard-caps parsed sources/citations locally (default `10`, max `100`); answer-cited URLs are collected first, so they survive the cap ahead of merely consulted sources. HTTP failures report OpenAI's structured `type`/`code`/`param`, never the free-form error message (which can echo a masked key).
      - Output may include `answer`, `sources`, `citations`, `searchQueries`, `usage`, `model`, `requestId`, `authMode: "api_key"`.
   - **OpenRouter** — `packages/coding-agent/src/web/search/providers/openrouter.ts`
      - Availability: credentials for the selected model provider.
      - Querying: POST `<model.baseUrl>/chat/completions` with `plugins: [{ id: "web", engine: "parallel", mode: "fast", max_results }]`, OpenRouter's Parallel search engine in fast mode (turbo mode covers only English and Japanese). `num_search_results` sets `max_results` (default `5`); `limit`, `recency`, `max_tokens`, and `temperature` are not used.
      - Uses omp's OpenRouter app headers unless overridden by configured headers. Response caching is opt-in. `compat.extraBody.provider` replaces the entire `compat.openRouterRouting` object. Web search ignores all other `extraBody` fields.
      - Parses answer and URL-citation annotations into sources/citations. Grounded responses without sources/citations are rejected by the orchestrator.
   - **Mistral**: `packages/coding-agent/src/web/search/providers/mistral.ts`
      - Availability: credentials for the selected model provider. `mistral` models declare this grounding.
      - Querying: POST `<model.baseUrl>/conversations` (the Conversations API; Chat Completions cannot carry the source references) with `tools: [{ type: "web_search" }]`, `instructions`, `store: false`, and `completion_args.max_tokens` / `temperature` from `max_tokens` / `temperature`. Directives are re-emitted Google-style in `inputs`; domain allow/block lists exist only as Organization admin settings.
      - Parses `message.output` text chunks into the answer and `tool_reference` chunks into sources/citations; `num_search_results ?? limit` caps sources locally (default `10`). `usage.connectors.web_search` gives the search count.
   - **Groq**: `packages/coding-agent/src/web/search/providers/groq.ts`
      - Availability: credentials for the selected model provider. Groq's GPT-OSS models (`gpt-oss` class) declare this grounding; `browser_search` is not offered on other Groq models. Groq's regional and sovereign endpoints do not offer the tool either, so a model whose `baseUrl` is a `*.groq.com` host other than the catalog's Groq endpoint (`api.groq.com`, or a `groq` `endpoint-hosts` entry) is skipped by the automatic chain, and an explicit pick fails with a 400 before any request; omp does not reroute it to the global endpoint. Other hosts (proxies, gateways) are assumed to forward to the global endpoint.
      - Querying: POST `<model.baseUrl>/chat/completions` with `tools: [{ type: "browser_search" }]`, `tool_choice: "required"`, and `reasoning_effort` from the candidate's thinking level (default `low`, as Groq recommends for browser search). `max_tokens` maps to `max_completion_tokens`; `temperature` passes through.
      - Sources come from `message.executed_tools[].search_results.results` and `browser_results` (pages the model opened), first occurrence of each URL. `num_search_results ?? limit` (default `10`, max `20`) caps them locally; with query directives the cap counts only sources that pass the orchestrator's constraint filter (scope held, `intitle:`/`filetype:`/date relaxed only when nothing matches), so that filter still sees every matching hit up to the cap. `usage.searchRequests` counts executed search actions (`name`, else `type`, equal to `browser.search` or `browser_search`), not page opens.
   - **Moonshot**: `packages/coding-agent/src/web/search/providers/moonshot.ts`
      - Availability: credentials for the selected `moonshot` model (the Kimi Open Platform key, `MOONSHOT_API_KEY`); Kimi Code keys stay with the `kimi` engine.
      - Querying: POST `<model.baseUrl>/tools/search_pro` (Web Search Pro) with `text_query`, `limit` (`num_search_results ?? limit`, rounded down, default `5`, max `20`), and `timeout_seconds` (the transport timeout minus 2 s of headroom, clamped to 1 to 60). Up to five `site:` hosts map to `sites`; `after:`/`before:` (or `recency`) map to `time_window.start` / `end`.
      - Each result's first non-empty passage (`chunks[].text`) becomes its snippet, falling back to `snippet`; `date` becomes `publishedDate`. No synthesized answer.
   - **MiniMax**: `packages/coding-agent/src/web/search/providers/minimax.ts`
      - Availability: credentials for the selected `minimax-code` / `minimax-code-cn` model (Token Plan key).
      - Querying: POST `<model base origin>/v1/coding_plan/search` with `{ q }`, the API behind MiniMax's official Token Plan MCP `web_search` tool. Directives are re-emitted Google-style. A non-zero `base_resp.status_code` on HTTP 200 is an error (1004/2049 as 401, 1008 as 402, 2013 as 400, others as 502). A plan rate limit (1002, or HTTP 429) is reported as 503 so it does not start the shared engine cooldown for sessions on other plan keys. Error messages carry only the code or HTTP status, never the server's text.
      - `organic[]` becomes sources (`link`, `snippet`, `date`), `related_searches` become related questions. Results inside the query's `site:`/`inurl:` scope rank ahead of the rest, then `num_search_results ?? limit` caps sources locally (default `10`, max `20`); the central scope filter drops what remains outside the scope.
   - **Venice**: `packages/coding-agent/src/web/search/providers/venice.ts`
      - Availability: credentials for the selected `venice` model.
      - Querying: POST `<model.baseUrl>/augment/search` with the model's configured headers, `query` (directives re-emitted with Brave's syntax: `after:`/`before:` stripped, since the endpoint has no freshness field; the orchestrator applies date bounds to `publishedDate`) and `limit` (`num_search_results ?? limit`, default `10`, max `20`); Venice's default Brave backend with zero data retention. A query over Venice's 400-character limit is rejected with a 400 before any request, since truncating would drop the trailing directives and still bill an unscoped search.
      - `results[]` (`title`, `url`, `content`, `date`) become sources. No synthesized answer.
   - **Qianfan**: `packages/coding-agent/src/web/search/providers/qianfan.ts`
      - Availability: credentials for the selected `qianfan` model.
      - Querying: POST `<model.baseUrl>/ai_search/web_search` with the query as a user message, `search_source: "baidu_search_v2"`, and `resource_type_filter: [{ type: "web", top_k }]` (`num_search_results ?? limit`, default `10`, max `50`). `site:` hosts map to `search_filter.match.site`; `after:`/`before:` (or `recency`) map to a closed `search_filter.range.page_time` window (`gte` / `lt`), since Baidu ignores a range missing either bound: an open start becomes `1970-01-01` and an open end `lte` today (UTC+8).
      - Web `references[]` become sources; an error body (`code`, `message`) on HTTP 200 fails the candidate.
      - Baidu searches only the first 72 characters of the query (non-ASCII characters count as two), so a longer rendered query is rejected with a 400 before any request.
   - **xAI** — `packages/coding-agent/src/web/search/providers/xai.ts`
      - Availability: credentials for the selected model's provider (`xai`, `xai-oauth`, or a compatible host). The role candidate chooses the provider; this adapter does not independently prefer OAuth over API-key models.
      - Querying: POSTs the Responses API with the selected `web` candidate's model id, `tools: [{ type: "web_search", ... }, { type: "x_search", ... }]`, and reasoning effort `low`; Grok decides per query whether to search the web, X posts, or both. A custom model-registry endpoint is supported, but official xAI OAuth credentials are refused for custom endpoints.
      - `site:` limited to `x.com`/`twitter.com`, or `from:<handle>` terms, send only `x_search`; `site:` without X hosts, or a bare `-site:x.com`/`-site:twitter.com`, sends only `web_search`. Up to five remaining `site:` or `-site:` hosts map to mutually exclusive `web_search` `allowed_domains` / `excluded_domains` filters (allow-list wins); path restrictions remain for central filtering.
      - `from:<handle>` and `site:x.com/<handle>` become `x_search` `allowed_x_handles`; `-from:<handle>` and `-site:x.com/<handle>` become `excluded_x_handles` (allow list wins; at most 20 each). The `from:` terms also stay in the query text.
      - `after:`/`before:` become `x_search` `from_date`/`to_date` (inclusive start, exclusive end, matching the directives) and also stay in the query text as hints, because `web_search` has no date fields. Without either bound, `recency` sets `from_date` to now minus one day/week/month/year (UTC).
      - The request carries no `search_parameters` (the deprecated Live Search field now returns 410).
      - `max_tokens` and `temperature` pass through. `num_search_results` (or `limit`) only caps parsed sources/citations locally via `clampNumResults(...)`, default `10`, max `30`; it is not sent as an upstream search-count parameter.
      - Output may include `answer`, `sources`, `citations`, `usage`, `model`, `requestId`, `authMode: "api_key" | "oauth"`.
   - **Z.AI** — `packages/coding-agent/src/web/search/providers/zai.ts`
      - Availability: env or `agent.db` credential for `zai`.
      - Querying: JSON-RPC `tools/call` against `https://api.z.ai/api/mcp/web_search_prime/mcp` for remote MCP tool `web_search_prime`.
      - Fallback chain inside the provider: tries `{query,count}`, then `{search_query,count}`, then `{search_query, search_engine:"search-prime", count}` when earlier attempts fail with argument-shape errors.
      - `limit` and `num_search_results` are collapsed together before dispatch.
      - Output may include parsed free-text `answer`, `sources`, `requestId`.
   - **Exa** — `packages/coding-agent/src/web/search/providers/exa.ts`
      - Availability: available unless `exa.enabled=false`. `EXA_API_KEY` or a stored credential for `exa` selects the API; otherwise search uses the public MCP, which counts as keyless. A configured credential that fails to resolve errors instead of downgrading to the MCP.
      - Querying: POST `https://api.exa.ai/search` with the resolved Exa API key, otherwise JSON-RPC `tools/call` against `https://mcp.exa.ai/mcp` for remote MCP tool `web_search_exa`. With a key, `exa.searchMode` picks the request: `lite` (default) sends `type: "lite"` with `contents.highlights` capped at 500 characters per result; `full` sends `type: "auto"` with per-result `contents.summary`, which Exa bills per page.
      - `objective` is sent as Exa's `objective` field (trimmed, up to 4096 characters) in both `lite` and `full` modes; the keyless MCP tool has no objective field.
      - `limit` and `num_search_results` are collapsed together before dispatch.
      - Output: `sources` (snippets from highlights, else summary or text), `requestId`, and in `full` mode a synthesized `answer` from up to 3 result summaries.
   - **TinyFish** — `packages/coding-agent/src/web/search/providers/tinyfish.ts`
      - Availability: `TINYFISH_API_KEY` or `agent.db` credential for `tinyfish`.
      - Querying: GET `https://api.search.tinyfish.ai` with `X-API-Key` and `query`; `recency` maps to `recency_minutes`.
      - `objective` is sent as TinyFish's `purpose`.
      - `limit` / `num_search_results`: collapsed, clamped to `1..20`, default `10`. TinyFish takes no result-count parameter, so the adapter paginates from `page=0` through at most `page=10`, stopping on a page with fewer than 10 results or once it has enough unique URLs, then slices locally. `lang:it-it` maps to `language=it`, `location=IT`. Output `sources`, `authMode: "api_key"`.
   - **Keenable** — `packages/coding-agent/src/web/search/providers/keenable.ts`
      - Availability: the auto chain admits it only with `KEENABLE_API_KEY` or a configured/stored `keenable` credential. An explicit `web/keenable` selection always runs: without a key it calls the keyless public endpoint (rate limited per IP, no account). A configured credential that fails to resolve errors instead of downgrading to the public endpoint.
      - Querying: POST `https://api.keenable.ai/v1/search` with `X-API-Key`, or POST `https://api.keenable.ai/v1/search/public` with `X-Keenable-Title: oh-my-pi` when no key resolves. Body `{ query, max_results }`; a single `site:` host maps to `site`, `after:`/`before:` map to `published_after`/`published_before`, and `recency` becomes a relative `published_after` (`1d`, `7d`, `1mo`, `1y`) unless the query already has an `after:` bound. Quoted phrases are kept; other directives are left to the post-filter. A directives-only query searches its constraint values (site hosts, `intitle:` words) as keywords; a date-only query is rejected.
      - `limit` / `num_search_results`: `params.numSearchResults ?? params.limit`, clamped to `1..50`, default `10`.
      - Output: `sources` (snippet from `snippet`, `published_at` as `publishedDate`), `authMode: "api_key"` or `"anonymous"`.
   - **Sofya** — `packages/coding-agent/src/web/search/providers/sofya.ts`
      - Availability: `SOFYA_API_KEY` or a configured/stored `sofya` credential.
      - Querying: POST `https://sofya.co/v1/search` with bearer auth. Body `{ query, search_depth: "snippets", max_results }`; `site:` / `-site:` hosts map to `include_domains` / `exclude_domains` (at most 10 each; further exclusions fall to the post-filter), `after:`/`before:` map to an inclusive `freshness` range `YYYY-MM-DD:YYYY-MM-DD` ending the day before `before:` (an open side spans to `1970-01-01` or today), and otherwise `recency` passes through as `freshness`. Quoted phrases and `-` exclusions are kept; other directives are left to the post-filter. A directives-only query searches its constraint values as keywords; a date-only query is rejected.
      - `limit` / `num_search_results`: `params.numSearchResults ?? params.limit`, clamped to `1..20`, default `10`.
      - Output: `sources` (snippet from `description`, else `content`; `published_date` as `publishedDate`), `searchQueries` with Sofya's `relaxed_query` or `altered_query` when it rewrote the query, `authMode: "api_key"`.
   - **Jina** — `packages/coding-agent/src/web/search/providers/jina.ts`
      - Availability: `JINA_API_KEY` or a configured/stored `jina` credential.
      - Querying: GET `https://s.jina.ai/<encoded query>?count=<count>` with bearer auth and JSON/no-content headers. A single `site:` host maps to `X-Site`; multiple sites remain inline.
      - Ignores `recency`, `max_tokens`, and `temperature`.
      - `num_search_results ?? limit` is clamped to `1..20`, default `5`, and caps parsed sources.
      - Output: `sources` only.
   - **Kagi** — `packages/coding-agent/src/web/search/providers/kagi.ts`, `packages/coding-agent/src/web/kagi.ts`
      - Availability: env or `agent.db` credential for `kagi`.
      - Querying: POST `https://kagi.com/api/v1/search` with `Authorization: Bearer <key>` and JSON body `{ query, workflow: "search", limit, filters?: { after } }`. `recency` maps to `filters.after` as a UTC `YYYY-MM-DD` string (`day`/`week`/`month`/`year`).
      - `limit` and `num_search_results` are collapsed together before dispatch, clamped to `1..40`, default `10`.
      - Output: `sources` (concatenated `data.search` + `data.video` + `data.news` + `data.infobox`, with video/news/infobox results tagged in the title), `relatedQuestions` (`data.adjacent_question` + `data.related_search` `props.question`), `answer` (`data.direct_answer[0].snippet ?? title`), `requestId` (`meta.trace`).
   - **Tavily** — `packages/coding-agent/src/web/search/providers/tavily.ts`
      - Availability: always available. `TAVILY_API_KEY` or a configured/stored `tavily` credential sends `Authorization: Bearer`; without one, requests use Tavily's rate-limited keyless mode (`X-Tavily-Access-Mode: keyless`), which counts as keyless. A configured credential that fails to resolve errors instead of downgrading.
      - Querying: POST `https://api.tavily.com/search` with `search_depth: "fast"` and no `include_answer`; Tavily returns ranked results only and the model writes the answer.
      - `recency` maps to `time_range` without narrowing to news. Query domain/date filters map to native fields; absolute dates override recency. A time-filtered response without sources retries once without time filters.
      - `num_search_results ?? limit` is clamped to `1..20`, default `5`.
      - Output: `sources`, `requestId`, `authMode: "api_key" | "keyless"`.
   - **SerpApi**: `packages/coding-agent/src/web/search/providers/serpapi.ts`
      - Availability: `SERPAPI_API_KEY` or a configured/stored `serpapi` credential through AuthStorage (`/login serpapi`). Not in the default `web` chain; select `web/serpapi` in the `web` role, a fallback chain, or per request. Every request spends one search of the account's monthly plan. Without a key, `web/serpapi` uses the Bifrost gateway's SerpApi client (`providers/bifrost.ts`).
      - Querying: GET `https://serpapi.com/search.json` with `api_key`. Plain queries use the `google_light` engine. A `recency` filter or more than 10 requested results switch to the full `google` engine, which receives `num` and `tbs=qdr:d|w|m|y`. Google-style operators are formatted into `q`. Every request sends a `json_restrictor` that keeps only organic, news, top-story, answer-box, knowledge-graph, related-question, and error fields.
      - `num_search_results ?? limit` is clamped to `1..20`, default `10`.
      - Output: `sources` (organic, then news and top stories, deduplicated by URL), `answer` (answer box, else the knowledge-graph title and description), `relatedQuestions`, `authMode: "api_key"`. SerpApi's "no results" reply is an empty result; an exhausted monthly plan fails with a quota error.
   - **Firecrawl** — `packages/coding-agent/src/web/search/providers/firecrawl.ts`
      - Availability: always available; uses keyless mode when no credential or self-hosted endpoint is configured. A configured credential that fails to resolve against the hosted API errors instead of downgrading to keyless mode.
      - Querying: POST `https://api.firecrawl.dev/v2/search` with `sources: [{ type: "web" }]`. The endpoint is built by the shared resolver in `packages/coding-agent/src/web/firecrawl.ts`, which applies the `FIRECRAWL_BASE_URL` (alias `FIRECRAWL_API_URL`) self-hosting override. Google-style operators are formatted into the query; `recency` and parsed absolute dates map to `tbs`.
      - `limit` / `num_search_results`: collapsed and clamped to `1..100`, default `10`; output `sources`, `requestId`, and `authMode: "api_key" | "keyless"`.
      - The shared client also exposes `/scrape` as a `providers.fetch` reader backend, requiring a Firecrawl credential; the in-process `local` engine (`renderHtml`/`Reader`) is the default backend. API reference: [docs.firecrawl.dev](https://docs.firecrawl.dev).
   - **Firecrawl Developer Index** (`firecrawl-dev`) — `packages/coding-agent/src/web/search/providers/firecrawl.ts`
      - Availability: explicit selection only; keyless unless a hosted-usable Firecrawl credential is configured. The index is hosted-only (a curated content index a self-hosted Firecrawl server does not serve), so `FIRECRAWL_BASE_URL` does not apply to it: a credential configured alongside a self-hosted base belongs to that server, is never sent to the hosted index, and the search runs keyless instead. A configured credential that fails to resolve against the hosted API errors instead of downgrading to keyless mode.
      - Querying: GET `https://api.firecrawl.dev/v2/search/developer` (always the hosted base) with `query`, `k`, and `passages=2`. It indexes GitHub issues, merged pull requests, READMEs and curated documentation, which suits error messages and library questions. `site:github.com/<owner>/<repo>` maps to `repos` (with `types=issue,pull_request,readme`); other operators are stripped.
      - Output: `sources` with matched passages as snippets, `authMode: "api_key" | "keyless"`.
   - **Brave** — `packages/coding-agent/src/web/search/providers/brave.ts`
      - Availability: `BRAVE_API_KEY` or a configured/stored `brave` credential. Without a key it answers through the Bifrost gateway's `Brave_Search` server and is available whenever the gateway is configured, so a `web` chain that lists `web/brave` reaches it automatically; it is not in the default chain.
      - Querying: GET `https://api.search.brave.com/res/v1/web/search` with `count`, `extra_snippets=true`, and recency `freshness=pd|pw|pm|py`. Absolute date bounds override recency; safe search defaults to `moderate`. The public tool path does not map `lang:` to Brave's optional language/country fields.
      - Gateway mode: `brave.searchMode` selects the gateway tool. `web` (default) calls `brave_web_search` with extra snippets; `llm-context` calls `brave_llm_context` and uses each URL's pre-extracted page text as the snippet. `llm-context` needs a Brave plan that includes LLM Context; otherwise the search fails with Brave's plan error and names the setting to change. A relayed rate limit (429) is reported as a rate limit, not as exhausted credits.
      - `limit` / `num_search_results`: `params.numSearchResults ?? params.limit`, clamped to `1..20`, default `10`.
      - Output: `sources`, `requestId`.
   - **Brave News** (`brave-news`): `packages/coding-agent/src/web/search/providers/brave.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only.
      - Querying: `Brave_Search.brave_news_search` with `count`; `recency` and date bounds map to `freshness`.
      - Output: `sources` (news articles dated from `page_age`).
   - **DeepWiki** (`deepwiki`): `packages/coding-agent/src/web/search/providers/code-docs.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only.
      - Querying: `DeepWiki.ask_wiki_question` about one GitHub repository. Name the repository with `site:github.com/owner/repo`, `repo:owner/repo`, a GitHub URL, or a leading `owner/repo`; without one the search fails before calling the gateway. An empty question asks for an overview.
      - Output: `answer` (DeepWiki's prose) and the repository URL as the source.
   - **grep.app** (`grepapp`): `packages/coding-agent/src/web/search/providers/code-docs.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only.
      - Querying: literal code search via `GrepApp.searchgithub`. The query is a code pattern (quotes around the whole pattern are stripped), narrowed by `repo:`, `path:`, `lang:`/`language:` and `site:github.com/owner/repo`.
      - Output: one source per matching file with its code snippets. No match returns no sources rather than an error.
   - **SerpApi** (`serpapi`): `packages/coding-agent/src/web/search/providers/bifrost.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only.
      - Engine: `google_light` by default; with `recency` set it switches to the full `google` engine (which honours `tbs`) with a `json_restrictor` field projection that keeps the reply under the gateway cap. `BIFROST_SERPAPI_ENGINE` overrides the engine.
   - **SerpApi verticals** (`serpapi-scholar`, `serpapi-news`, `serpapi-patents`, `serpapi-forums`) — `packages/coding-agent/src/web/search/providers/bifrost.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only.
      - Querying: `SerpAPI.search(mode="compact", params={q, engine, output: "md"})` with engine `google_scholar`, `google_news`, `google_patents` or `google_forums`. These engines' JSON replies (40-60 KB) exceed the gateway's 32 KiB `executeToolCode` cap, so the provider asks for SerpApi's Markdown rendering and reads the `## … Results` tables by column name. SerpApi's `## Error` section (for example "hasn't returned any results") is reported as the failure.
      - `recency`: `serpapi-news` appends a `when:1d|7d|30d|1y` operator to the query, `serpapi-scholar` sets `as_ylo` (and passes the result count as `num`, `1..20`), `serpapi-patents` sets `after=publication:YYYYMMDD`, and `serpapi-forums` sets `tbs`.
      - Output: `sources` (title, URL, snippet, date, source/assignee).
   - **YouTube transcript** (`serpapi-transcript`) — `packages/coding-agent/src/web/search/providers/bifrost.ts`, `packages/coding-agent/src/web/youtube-transcript.ts`
      - Availability: the Bifrost MCP gateway, on explicit selection only. The query is a YouTube URL or 11-character video id.
      - Querying: a Starlark snippet runs SerpApi's `youtube_video_transcript` engine inside the gateway and returns `m:ss text` lines in pages under the 32 KiB cap (SerpApi serves the repeated search from its cache); YouTube's keyless oEmbed endpoint supplies the title and channel. Videos without captions fail with SerpApi's message.
      - Output: `answer` (Markdown with chapters and the timestamped transcript), one `source` for the video.
   - **Gateway result cap**: every gateway provider fails with an explicit "truncated the tool result" error when the gateway returns its `{"truncated": true, "original_bytes": N, "text": …}` wrapper, instead of parsing the fragment.
   - **Context7** — `packages/coding-agent/src/web/search/providers/bifrost.ts`
      - Availability: the Bifrost MCP gateway (`BIFROST_MCP_ENDPOINT` and `BIFROST_MCP_API_KEY`), on explicit selection only. Library documentation is not open-web search, so the auto chain never reaches it.
      - Querying: two gateway calls. `Context7.resolve_library_id` takes the query as the library name and uses the first `Context7-compatible library ID` it names; `Context7.query_docs` then returns that library's documentation sections.
      - `limit` / `num_search_results`: default `5`, clamped to `1..10`.
      - Output: `sources` from each `### <title>` section (its `Source:` URL and passage). No synthesized `answer`.
   - **Opera Neon** — `packages/coding-agent/src/web/search/providers/opera.ts`
      - Availability: explicit selection only (`isAvailable()` is `false`). It needs the gateway chat provider from `models.yml` (`bifrost`, or `BIFROST_RESEARCH_PROVIDER`) with the opera-shim's `Opera/*` models. Opera chat shares a ~300 requests/day quota and answers in ~10-20 s, so the auto chain never spends it.
      - Querying: one chat completion through the shared gateway chat transport (`src/web/gateway/chat.ts`, also used by the `opera` and `raycast` deep_research engines) to `Opera/claude-opus-5-5` (`BIFROST_OPERA_SEARCH_MODEL` overrides). Opera grounds the answer against the live web; the system prompt asks for a `Sources:` list of markdown links. Directives and `recency` are not mapped natively.
      - `limit` / `num_search_results`: default `10`, clamped to `1..20`.
      - Output: `answer`, `model`, and `sources` parsed from the answer: markdown links, bare `http(s)` URLs, then scheme-less `host/path` references in a trailing `Sources` section. The shim returns no structured citations.
   - **Configured gateway engines** — `packages/coding-agent/src/web/search/providers/gateway-engine.ts`, config in `packages/coding-agent/src/web/search/gateway-engines.ts`
      - Configuration: `providers.gatewaySearch` maps a provider id to `{ server, tool, args, results?, label?, description?, maxResults? }`. `args` maps the tool's keyword arguments to JSON values whose strings may name `{query}` (also inside a longer string), `{limit}` (whole value, the clamped result count) and `{recency}` (whole top-level value, omitted when unset). `results.format` is `json` (default: the result, or JSON text it holds, is a hit array, or a top-level object whose `results.path` field is one) or `records` (text of blank-line-separated `key: value` blocks). `results.title`/`url`/`snippet`/`date` name the hit fields (defaults `title`, `url`, `snippet`); `results.answer` names a top-level answer field.
      - Superseded ids: an engine configured as `grepapp`, `deepwiki` or `brave-news` (ids that later became built-in providers) is skipped with a warning and the built-in provider answers the id; the rest of `providers.gatewaySearch` still loads.
      - Validation: on settings load and before every write. Ids must match `^[a-z][a-z0-9-]{0,31}$` and not collide with a built-in provider; `server`, `tool` and argument names must be identifiers (they are spliced into the gateway's Starlark snippet); unknown keys and placeholders, a template without `{query}`, a dotted result path, and a `Server.tool` a built-in provider already wraps are rejected. When the provider first loads, the gateway's `servers/<Server>/<tool>.pyi` stub must declare the tool and every configured argument, or the engine fails before any call; a failed load is retried on the next search. Write `tool` as the stub spells it: the gateway renames upstream tools, so grep.app's `searchGitHub` is `searchgithub` and Context7's `query-docs` is `query_docs`.
      - Every result must hold a hit list. A tool that answers only in prose (DeepWiki's `ask_wiki_question` returns plain text) fails each search with `returned text instead of a result list`, even with `results.answer` set; the built-in `deepwiki` provider covers that tool.
      - Example: grep.app's literal code search, mounted on the gateway as `GrepApp` (`https://mcp.grep.app`), whose result is one `Repository:`/`Path:`/`URL:` block per file followed by snippet blocks that carry no URL and are dropped. The built-in `grepapp` provider wraps the same tool and keeps the snippets; the example only shows the engine format:

        ```yaml
        providers:
          gatewaySearch:
            codesearch:
              label: grep.app
              description: Literal code search over ~1M public GitHub repos. The query is a code pattern, not keywords.
              server: GrepApp
              tool: searchgithub
              args:
                query: "{query}"
              results:
                format: records
                title: Path
                url: URL
                snippet: Repository
        ```
      - Availability: the Bifrost MCP gateway. Not in the role defaults: it runs when named through `provider` or listed as `web/<id>` in the `web` chain.
      - Querying: one gateway call. Directives reach the engine as terms and phrases only; the central constraint pass enforces the rest.
      - `limit` / `num_search_results`: default `min(10, maxResults)`, clamped to `1..maxResults` (`maxResults` defaults to `10`, at most `50`).
      - Output: `sources` (deduplicated by URL; hits without an `http(s)` URL are dropped), optional `answer`, `authMode: "bifrost-gateway"`.
   - **DeepSeek** — `packages/coding-agent/src/web/search/providers/deepseek.ts`
      - Availability: `DEEPSEEK_API_KEY` or a configured/stored `deepseek` credential (the same key as DeepSeek chat models).
      - Querying: POST `https://api.deepseek.com/v1/tools/search` with `{ query, count }` and `Authorization: Bearer <key>`. Directives are rewritten into DeepSeek's operator set: quoted phrases, `-term`, `site:` hosts joined with `OR`, `-site:`, `lang:` (primary subtag), and `after:`/`before:`. `recency` becomes an `after:` date unless the query already has one. Queries over 128 characters (the API limit) fail before the request.
      - `limit` / `num_search_results`: `params.numSearchResults ?? params.limit`, clamped to `1..50`, default `10`.
      - Output: `sources` (snippet is the model-oriented `summary`, falling back to `snippet`), `authMode: "api_key"`. Billed per successful non-empty request.
   - **Kimi** — `packages/coding-agent/src/web/search/providers/kimi.ts`
      - Availability: `MOONSHOT_SEARCH_API_KEY`, `KIMI_SEARCH_API_KEY`, or an `agent.db` credential for `kimi-code` / `kimi-code-global`. `MOONSHOT_API_KEY` and stored `moonshot` credentials are intentionally rejected because the Open Platform key does not authenticate the Kimi Code search service.
      - Querying: POST to `MOONSHOT_SEARCH_BASE_URL` / `KIMI_SEARCH_BASE_URL` / the credential's regional default (`https://api.kimi.com/coding/v1/search` for env keys and `kimi-code`, `https://api.kimi.ai/coding/v1/search` for `kimi-code-global`) with `text_query`, `limit`, `enable_page_crawling`, `timeout_seconds: 30`.
      - `limit` / `num_search_results`: `params.numSearchResults ?? params.limit`, clamped to `1..20`, default `10`.
      - Output: `sources`, `requestId`.
   - **Parallel** — `packages/coding-agent/src/web/search/providers/parallel.ts`, `packages/coding-agent/src/web/parallel.ts`
      - Availability: always available and first in the automatic chain, using authenticated search when configured, else Stencil Cloud with a Stencil credential, else the credential-free MCP. A configured credential that fails to resolve errors instead of downgrading to the MCP.
      - Stencil Cloud: without a Parallel key, a Stencil credential (`STENCIL_API_KEY`, the `/login` → Stencil account, or Tern's) sends the same body to Stencil Cloud's `/v1/search` (`STENCIL_SEARCH_URL`, else under `STENCIL_CLOUD_URL`, default `https://cloud.stencil.so`), which runs it on Stencil's Parallel key, bills the Stencil account and answers Parallel's own JSON; results still report provider `parallel`. When Cloud does not serve the account (no Cloud access, credits or limits spent, route missing) the search falls back to the MCP, and the Stencil route stays off for that credential for hours (access) or until `Retry-After` (limits); with `providers.webKeyless` off it errors instead. An invalid request (Cloud's 400, 413 or 422) errors without a fallback.
      - Querying: authenticated requests POST `https://api.parallel.ai/v1/search` with `objective`, one search query in `search_queries`, `mode:"fast"`, `max_chars_total` (1000 per requested result), and `advanced_settings: { max_results, source_policy? }`. Domain filters and `after:`/recency map to `source_policy`; explicit `after:` wins. Keyless requests call `web_search` at `https://mcp.parallel.ai/mcp` with only `objective` and `search_queries`, retaining query operators and a recency-derived date hint; no session or model identifiers are sent. The client identifies as `omp/<version>`.
      - When `objective` is given it is sent as Parallel's `objective` and the query goes only into `search_queries`, on both the authenticated and keyless paths; otherwise the query fills both.
      - There is no provider fan-out here despite the name; the current adapter always sends a one-element `search_queries` array.
      - `limit` and `num_search_results` are collapsed together before dispatch, clamped to `1..40`, default `10`.
      - Output: `sources`, `requestId`.
   - **Synthetic** — `packages/coding-agent/src/web/search/providers/synthetic.ts`
      - Availability: env or `agent.db` credential for `synthetic`.
      - Querying: POST `https://api.synthetic.new/v2/search` with `{ query }`.
      - Ignores `recency`, `max_tokens`, and `temperature`.
      - `limit` and `num_search_results` are collapsed together before dispatch.
      - Output: `sources` only.
   - **Ollama** — `packages/coding-agent/src/web/search/providers/ollama.ts`
      - Availability: `OLLAMA_CLOUD_API_KEY` env or `agent.db` credential for `ollama-cloud`.
      - Querying: POST `https://ollama.com/api/web_search` with `{ query, max_results }`, `Authorization: Bearer <key>`.
      - Ignores `recency`, `max_tokens`, and `temperature`.
      - `limit` and `num_search_results` are collapsed together before dispatch, clamped to `1..10`, default `5`.
      - Output: `sources` only.
   - **SearXNG** — `packages/coding-agent/src/web/search/providers/searxng.ts`
      - Availability: endpoint from `searxng.endpoint` setting or `SEARXNG_ENDPOINT` env.
      - Querying: GET `<endpoint>/search?format=json&q=...`; settings can select categories, language, engines, and safe search (`0`, `1`, `2`). Engine shortcuts resolve through `/config`; `lang:` overrides the configured language and external bangs are stripped before dispatch.
      - Auth precedence: Basic auth (`searxng.basicUsername` / `searxng.basicPassword` or env equivalents) over bearer token (`searxng.token` / `SEARXNG_TOKEN`). Basic credentials are validated for RFC 7617 restrictions.
      - `recency` maps to `time_range`; `week` is downgraded to `month` because SearXNG does not support week.
      - `limit` and `num_search_results` are collapsed together before dispatch, clamped to `1..20`, default `10`.
      - Output: `sources`, optional `answer` from the instance's answer records, and `relatedQuestions` from `suggestions`. Empty source lists with upstream-engine failures raise a provider error.
   - **DuckDuckGo** — `packages/coding-agent/src/web/search/providers/duckduckgo.ts`
      - Availability: always available; no API key.
      - Querying: POST the no-JS HTML frontend `https://html.duckduckgo.com/html/` with `q`, locale `kl` (default `us-en`; recognized `lang:` locales override it), and optional recency `df=d|w|m|y`; unwraps DuckDuckGo redirect URLs. This path does not escalate to Chromium.
      - `recency` maps to `df`; values outside `day|week|month|year` are ignored.
      - `limit` / `num_search_results`: collapsed and clamped to `1..20`, default `10`; output exposes `sources` only (DuckDuckGo's HTML page does not return a standalone abstract).
      - DuckDuckGo serves a bot-detection challenge (HTTP 200/202 with an `anomaly-modal` body) when it throttles datacenter or shared-egress IPs. The adapter detects this and raises a `SearchProviderError` so the orchestrator can fall through to the next configured provider with a clear cause.
   - **Startpage** — `packages/coding-agent/src/web/search/providers/startpage.ts`
      - Availability: always available; no API key. It proxies Google's index, GETs the homepage to obtain the `sc` anti-bot form token, then POSTs `/sp/search` (with a tokenless GET fallback). `recency` maps to `with_date=d|w|m|y`.
      - Bot/challenge or consent pages raise a provider-tagged `SearchProviderError` (429) so the chain advances.
   - **Google / Ecosia / Mojeek** — `providers/google.ts`, `providers/ecosia.ts`, `providers/mojeek.ts`
      - Availability: always available; no API key. `browserFetch` (`providers/browser-page.ts`) tries a browser-profiled plain fetch first and escalates fetch failures, non-2xx statuses, and challenge bodies to the shared stealth headless browser (`acquireBrowser`); an injected `params.fetch` (tests) never escalates.
      - Google: seeds cookies via the homepage, then loads the rendered SERP; `recency` maps to `tbs=qdr:*`. Ecosia sits behind Cloudflare (hence the browser); its organic results are Google-backed; `recency` is a server-side no-op and silently ignored. Mojeek fronts an ALTCHA proof-of-work wall that the browser path auto-solves; `recency` maps to `since=day|week|month|year`.
      - Challenge pages (Google `unusual traffic`, Ecosia Firewall, Mojeek ALTCHA/robot 403) raise provider-tagged `SearchProviderError`s (429).
   - **Hacker News** — `packages/coding-agent/src/web/search/providers/hackernews.ts`
      - Availability: always available; no API key. Outside the default chain; HN-only queries route to it (see **Hacker News-only queries**).
      - Querying: GETs the HN Search API (`https://hn.algolia.com/api/v1/search`, relevance-ranked) once with `tags=story` and once with `tags=comment`. Quoted phrases and `-exclusions` stay in `query` (`advancedSyntax=true`); `OR` alternatives are sent as keywords and listed in `optionalWords`; `intitle:`/`intext:`/`inurl:` values become plain keywords. A query without keywords sends an empty `query` for stories only, listing the highest-scored stories of the date range.
      - `after:`/`before:` become `numericFilters` on `created_at_i` (inclusive start, exclusive end); without either, `recency` sets the lower bound to the UTC start of the day 1/7/30/365 days ago.
      - `limit` / `num_search_results`: collapsed and clamped to `1..30`, default `10`, sent as `hitsPerPage` for each kind. Stories lead and take half the slots, comments the rest; either kind backfills the other's shortfall.
      - Output: `sources` only. Every source links the HN item page (`https://news.ycombinator.com/item?id=…`), never a story's submitted link. Story snippets carry points, comment count, submitter, the submitted link, and any text body; comment sources are titled `Comment by <author> on: <story title>` with the comment text as snippet.
   - **SEC EDGAR**: `packages/coding-agent/src/web/search/providers/sec.ts`
      - Availability: always available; no API key. Outside the default chain; EDGAR-filings queries route to it (see **EDGAR-filings queries**).
      - Querying: GETs EDGAR full-text search (`https://efts.sec.gov/LATEST/search-index`), which matches the text of every filing and exhibit since 2001, ranked by relevance. Quoted phrases, `-exclusions`, and `OR` groups stay in `q`; `intitle:`/`intext:`/`inurl:` values become plain keywords; `site:` only selects the engine. A query without keywords is rejected (400) without a request.
      - Identity: SEC asks automated clients to declare who they are. Requests send `SEC_EDGAR_USER_AGENT` (`Name contact@example.com`) when set, else `omp/<version>`. A 403 names that variable.
      - `after:`/`before:` become the inclusive filing-date window `startdt`/`enddt` (`before:` is exclusive, so `enddt` is the day before); without either, `recency` sets `startdt` to the UTC start of the day 1/7/30/365 days ago.
      - `limit` / `num_search_results`: collapsed and clamped to `1..100` (one API page), default `10`.
      - Output: `sources` only. Each links the matching document in the EDGAR archives (`https://www.sec.gov/Archives/edgar/data/<cik>/<accession>/<file>`), titled `<filer>: <form>` plus the exhibit type for exhibits; the snippet carries the document description, period, filing date, and business location. An `error` in a 200 response raises a 400 `SearchProviderError`.
   - **GDELT**: `packages/coding-agent/src/web/search/providers/gdelt.ts`
      - Availability: always available; no API key. Outside the default chain: it runs only when `modelRoles.web`, `retry.fallbackChains.web`, or a per-request selector (`omp q --model web/gdelt "…"`) names it.
      - Querying: GETs the DOC 2.0 API (`https://api.gdeltproject.org/api/v2/doc/doc`, `mode=artlist`, `sort=hybridrel`: textual relevance blended with outlet popularity) over worldwide online news of the last three months. Quoted phrases, `-exclusions`, and `OR` groups stay in `query`; `intitle:`/`intext:`/`inurl:` values become plain keywords; `site:` hosts become `domain:` operators (several are `OR`ed) and a host-only `-site:` becomes `-domain:`. A path-qualified `-site:` is left to the central URL post-filter, so it does not drop the rest of the domain.
      - `after:`/`before:` become `startdatetime`/`enddatetime`; without either, `recency` maps to `timespan` `1d`/`1w`/`1m`, and `year` to the full `3m` window.
      - `limit` / `num_search_results`: collapsed and clamped to `1..50`, default `10`, sent as `maxrecords`.
      - Rate limit: GDELT answers 429 to more than one request every five seconds, so searches in one process take turns five seconds apart. A search that waits 30 s for its turn raises a 429 `SearchProviderError` (queue saturated); the transport timeout starts only when the request is sent. A GDELT 429 also raises a provider-tagged error and the chain advances. Query errors arrive as 200 plain text and raise a 400 carrying GDELT's message; a broken or malformed reply raises a 502.
      - Output: `sources` only, each with the article title and URL, and domain, source country, language, and first-seen (crawl) time as snippet. The crawl time is not a publication date, so it does not fill `publishedDate` and date constraints do not read it.
   - **Public Web** — `packages/coding-agent/src/web/search/providers/public.ts`
      - Availability: explicit selection only (`isAvailable()` is `false`; `isExplicitlyAvailable()` is `true`).
      - Querying: fans out to the five credential-free engines (`startpage`, `google`, `duckduckgo`, `ecosia`, `mojeek`), then consolidates. URLs are deduplicated on a canonical key (host without `www.`, normalized trailing slash, query preserved, fragment removed), ranked by cross-engine consensus, then best per-engine rank; the longest snippet wins.
      - Deadline race (`fanOutWithDeadlines()` in `providers/utils.ts`): returns at the earliest of all engines settled, 5s soft deadline with at least one success, or 30s hard cap; stragglers are aborted. Individual engine failures are tolerated; it fails only when every engine fails.
   - **Academic Papers** — `packages/coding-agent/src/web/search/providers/papers/`
      - Availability: explicit selection only (`isAvailable()` is `false`; `isExplicitlyAvailable()` is `true`); no API key required. Keyless for `providers.webKeyless` unless every configured index has a credential.
      - Indexes: `papers.sources` (`PAPERS_SOURCES`), comma-separated, in ranking-tiebreak order; default `openalex,semantic,europepmc,crossref`. An unknown name fails the search with a 400. `papers.email` (`PAPERS_EMAIL`) is sent as `mailto` to OpenAlex and Crossref (polite pools) and in the `User-Agent`. Optional credentials: `openalex` (`OPENALEX_API_KEY`, sent as `api_key`; keyless OpenAlex shares a small per-IP daily budget) and `semantic-scholar` (`SEMANTIC_SCHOLAR_API_KEY`, sent as `x-api-key`; the keyless pool answers 429 often).
      - Querying: keywords and quoted phrases go to each index's search endpoint (Semantic Scholar and Crossref get them without quotes; Semantic Scholar also without hyphens). Directives: `doi:<doi>` looks the work up directly in every index and ignores other keywords; `cites:<id>` lists works citing `<id>` and `refs:<id>` the works it references, where `<id>` is a DOI, `arXiv:<id>`, or OpenAlex work id (`W123`). OpenAlex resolves DOIs to its work id and filters `cites:`/`cited_by:` (most-cited first without keywords); Semantic Scholar uses its citations/references edges for DOIs and arXiv ids when no keywords are given; Crossref and Europe PMC are skipped with a note. `after:`/`before:` (or `recency`) map to each index's publication-date filter, with the exclusive `before:` turned into an inclusive end date. A query with neither keywords nor a directive, or a malformed operand, fails with a 400.
      - Merge: one record per work, keyed by lower-cased DOI, arXiv id (arXiv DOIs `10.48550/arxiv.*` included), or normalized title + year (titles of at least 20 alphanumeric characters). Fields merge across indexes: longest abstract and author list, highest citation count, first venue and open-access PDF, full date over a bare year. Ranking: number of indexes that returned the work, then best per-index rank, then first appearance, so single-index results interleave in index order.
      - Deadline race: the shared fan-out with a `4s` soft deadline (`1.5s` for `doi:` lookups) and `30s` hard cap. OpenAlex and Semantic Scholar answer in about 0.1-1s and Crossref in 1-2.5s; uncached Europe PMC searches take 20-40s and usually miss the soft deadline. A 429 is retried once when the index asks for at most 3s (1s when it names no delay), and a transport failure (no response at all) is retried once after 1s. Failure notes carry the HTTP status and the error body's `message`/`error` text.
      - Output: `sources` link `https://doi.org/<doi>`, except arXiv-minted DOIs (`10.48550/arxiv.*`), which link `https://arxiv.org/abs/<id>` directly (the DOI only redirects there); without a DOI, `https://arxiv.org/abs/<id>`, else the index landing page, so `read` can open them; the snippet's first line names the indexes, citation count, venue, arXiv id, and open-access PDF, followed by up to 600 characters of abstract; `author` lists three names then `et al.`. `answer` is the per-index coverage note, e.g. `Indexes: OpenAlex 12 (0.4s); Semantic Scholar failed: Semantic Scholar HTTP 429; Europe PMC timed out after 4.0s; Crossref 12 (1.9s).` The call fails with a 503 only when no index answered.
      - Cache: answered searches are kept in process (64 entries, 15 minutes) keyed by index list, contact address, and the parsed query; a hit returns the stored response with ` (cached)` appended to `answer`.
      - Full text is not fetched: `read` the DOI, arXiv, or PDF URL.
      - Replaces the earlier Bifrost-gateway `papers` backend (`Research.search_papers`). That tool is no longer reserved for a built-in provider, so a gateway deployment can keep it as a configured engine, e.g. `providers.gatewaySearch: { papers-mcp: { server: Research, tool: search_papers, args: { query: "{query}", max_results_per_source: "{limit}" }, results: { path: papers, snippet: abstract, date: published_date } } }`.

## Side Effects

- Network
   - Calls one or more external search providers over HTTPS until one succeeds or all fail.
   - Provider-specific transports include JSON POST (including OpenAI Responses), JSON GET, SSE streaming (Perplexity OAuth/API, Gemini, Codex), and JSON-RPC over HTTP (Z.AI).
- Subprocesses / native bindings
   - Most HTTP/API adapters spawn nothing. Google, Ecosia, and Mojeek first try a plain fetch, but failed, non-2xx, or challenged production responses can acquire the project-shared broker-owned headless Chromium. Hosts without a CLI worker entry (such as an embedded SDK host) instead launch process-local Chromium.
   - This fallback can start a Chromium process and create its browser-profile lifecycle. On first browser use it can also download Chromium into the omp Puppeteer cache unless a system Chromium or `PUPPETEER_EXECUTABLE_PATH` is available. The search adapter itself uses no native binding.
- Session state (transcript, memory, jobs, checkpoints, registries)
   - Uses a module-global provider-instance cache in `packages/coding-agent/src/web/search/provider.ts`.
   - `packages/coding-agent/src/tools/index.ts` gates tool availability behind `cfgWebSearchEnabled.get(session.settings)` (`web_search.enabled`, defined in `packages/coding-agent/src/tools/settings.ts`).
- Background work / cancellation
   - Many provider adapters accept `AbortSignal`; `WebSearchTool.execute()` passes the tool call signal into `executeSearch()`, which forwards it as `params.signal` to providers and rethrows cancellation during fallback.

## Limits & Caps

- Default chain length: 11 selectors (the `web` role defaults in `packages/catalog/src/compat/rules/runtime/behavior.kdl`).
- `formatForLLM()` truncates source snippets and citation text to 240 chars (`packages/coding-agent/src/web/search/index.ts`).
- `formatForLLM()` emits at most 3 search queries, each truncated to 120 chars (`packages/coding-agent/src/web/search/index.ts`).
- Brave result count: default `10`, max `20` (`DEFAULT_NUM_RESULTS`, `MAX_NUM_RESULTS` in `packages/coding-agent/src/web/search/providers/brave.ts`).
- DeepSeek result count: default `10`, max `50`; query length max `128` characters (`packages/coding-agent/src/web/search/providers/deepseek.ts`).
- Qianfan result count: default `10`, max `50`; query length max `72` characters, non-ASCII counting as two (`packages/coding-agent/src/web/search/providers/qianfan.ts`).
- Keenable result count: default `10`, max `50` (`packages/coding-agent/src/web/search/providers/keenable.ts`).
- Sofya result count: default `10`, max `20` (`packages/coding-agent/src/web/search/providers/sofya.ts`).
- TinyFish count: default `10`, max `20`; a page holds up to `10` results, fetched from pages `0..10` until enough unique sources or a short page.
- Jina count: default `5`, max `20`; OpenRouter plugin breadth: default `5`.
- DuckDuckGo result count: default `10`, max `20` (`packages/coding-agent/src/web/search/providers/duckduckgo.ts`).
- Startpage / Google / Ecosia / Mojeek result count: default `10`, max `20` (their `providers/*.ts` modules).
- Public Web result count: default `15`, max `30`; fan-out soft deadline `5s`, hard cap `30s` (`packages/coding-agent/src/web/search/providers/public.ts`).
- Academic Papers result count: default `12`, max `40`, also the per-index request size; fan-out soft deadline `4s` (`1.5s` for `doi:` lookups), hard cap `30s` (`packages/coding-agent/src/web/search/providers/papers/index.ts`).
- Tavily result count: default `5`, max `20` (`packages/coding-agent/src/web/search/providers/tavily.ts`).
- SerpApi result count: default `10`, max `20` (`packages/coding-agent/src/web/search/providers/serpapi.ts`).
- Firecrawl result count: default `10`, max `100` (`packages/coding-agent/src/web/search/providers/firecrawl.ts`).
- Kimi result count: default `10`, max `20`; request timeout field fixed to `30` seconds (`packages/coding-agent/src/web/search/providers/kimi.ts`).
- Parallel result count: default `10`, max `40`; excerpt budget `1_000` chars per requested result, sent as `max_chars_total` (`packages/coding-agent/src/web/search/providers/parallel.ts`, `packages/coding-agent/src/web/parallel.ts`).
- Kagi result count: default `10`, max `40` (`packages/coding-agent/src/web/search/providers/kagi.ts`).
- SearXNG result count: default `10`, max `20` (`packages/coding-agent/src/web/search/providers/searxng.ts`).
- OpenAI API local sources/citations cap: `num_search_results` before `limit`, default `10`, max `100`; the count is not sent upstream (`packages/coding-agent/src/web/search/providers/openai.ts`).
- xAI local sources/citations cap: `num_search_results` before `limit`, omitted/invalid/zero => default `10`, max `30`; the count is not sent upstream (`packages/coding-agent/src/web/search/providers/xai.ts`).
- Perplexity Search API modes (`fast`, `standard`): `max_results` defaults to `10`, max `20`. `agent` mode defaults: `max_tokens = 8192`, `temperature = 0.2`, `num_search_results = 20` (`packages/coding-agent/src/web/search/providers/perplexity.ts`).
- Anthropic defaults: `DEFAULT_MAX_TOKENS = 4096` when the provider omits `max_tokens` (`packages/coding-agent/src/web/search/providers/anthropic.ts`).
- Gemini HTTP retries: up to `3` retries, exponential base delay `1000` ms, each retry delay capped at `5 * 60 * 1000` ms; the transport abort signal bounds attempts and delays.

## Errors

- Tool-level no-candidate case returns a normal tool result with `Error: No web search model configured.` (or `No web search model matches selector "<model>".`, or the `providers.webKeyless` message when that setting skipped every candidate); it does not throw.
- Tool-level all-failed case also returns a normal tool result with `Error: ...`; the message is either the single normalized provider error or a semicolon-separated summary of all failed providers.
- Provider adapters usually throw `SearchProviderError(provider, message, status)` for HTTP or protocol failures.
- Availability is provider-specific: most credentialed adapters inspect AuthStorage, while keyless engines and explicitly selected Perplexity/Public Web have separate admission rules.
- Per-provider notable failures:
   - Anthropic: missing credentials throw a plain `Error`; a `404` is remapped to a special final message by `formatSearchProviderFailure()`.
   - Perplexity: no admitted auth method raises `SearchProviderError("perplexity", ..., 401)`; ask-stream `error_code` events also become provider errors.
   - Gemini: auth refresh and HTTP retries are internal; exhausted failures surface through the shared provider failure handling.
   - Codex and Gemini both fail if the HTTP response has no body after a `200`.
   - Z.AI treats malformed SSE/JSON-RPC payloads as provider errors and retries only argument-shape failures across request variants.
   - SearXNG `findAuth()` can throw configuration errors before any HTTP call if Basic auth fields are incomplete or invalid.

## Notes

- The model-facing schema never exposes a model; its `provider` enum carries this session's configured gateway engines, fixed at the tool's first schema read so a settings change never rewrites the tool mid-session. CLI callers pin a catalog selector through `SearchQueryParams.model`, passed to `executeSearch()` apart from the tool arguments.
- `searchChain()` loads provider modules lazily as the chain reaches them. Provider instances are cached per id (`packages/coding-agent/src/web/search/provider.ts`), and asking for labels via `getSearchProviderLabel()` does not trigger imports.
- Most providers treat `limit` and `num_search_results` as the same number because adapters pass `params.numSearchResults ?? params.limit`. Perplexity preserves both concepts. TinyFish uses the collapsed value as a local cap and paginates when more results are needed (it takes no result-count parameter). xAI uses it only to cap parsed sources/citations (`10` default, `30` max).
- `recency` has native or engine-query mappings in Brave, Brave News, SerpApi (`serpapi` and its verticals), DeepSeek, Perplexity, Parallel, Tavily, SearXNG, Kagi, TinyFish, Keenable, Sofya, Firecrawl, DuckDuckGo, Startpage, Google, Mojeek, Hacker News (`created_at_i` lower bound), SEC EDGAR (`startdt`), GDELT (`timespan`), Academic Papers (publication-date lower bound), Qianfan (`page_time` window on Baidu's UTC+8 calendar), and xAI (`x_search` `from_date` when no `after:`/`before:` bound is given). Ecosia ignores it. Public Web forwards the request to its engines.
- `SEARCH_PROVIDER_LABELS` in `packages/coding-agent/src/web/search/provider-types.ts` is the id→label registry for every search implementation (engines and groundings); provider ids, `SearchResponse`, and the transcript renderer all derive from it. Selection itself lives only in the `web` model role.
- The credential-free scrapers close the auto chain: Startpage and DuckDuckGo precede the browser-backed Ecosia, Google, and Mojeek paths; `public` is listed last and never auto-selected.
- `/login exa` stores the pasted key in AuthStorage; Exa resolves stored or environment credentials before the unauthenticated `https://mcp.exa.ai/mcp` fallback.
- A single-provider search keeps the engine's own order for natively ranked providers (`exa`, `parallel`, `tavily`, `firecrawl`, `firecrawl-dev`, `perplexity`, `brave`); other providers' multi-source answers go through the decision layer's evidence reranker.
