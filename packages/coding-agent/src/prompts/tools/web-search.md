Known URLs/programmatic data → `read`.
Query: site: or -site:, after: or before: YYYY-MM-DD, inurl:, intitle:, filetype:, "phrase", -term, OR.
{% if xSearch %}
X posts/reactions → site:x.com, site:x.com/<handle>, or from:<handle>; -from:<handle> excludes.
{% endif %}
Hacker News stories/comments → site:news.ycombinator.com.
SEC filing text (10-K, 8-K, exhibits) → site:sec.gov/Archives.
Prefer primary sources; MUST link citations.
`provider`: omit to use the configured fallback chain. Set it to target a corpus the chain will not reach: `papers` (scholarly literature; `doi:<doi>` looks one up, `cites:<doi|arXiv:id>` lists citing works, `refs:<doi|arXiv:id>` its references), `x` (real-time X/Twitter posts), `public` (every keyless engine fanned out and deduplicated), `serpapi` (verbatim Google SERP incl. answer box), `grok` (Grok's own web search through the gateway, answered with citations), or any named engine. An unconfigured provider fails the call instead of falling back — retry without `provider`. A provider the user excluded via `providers.webSearchExclude` is refused, never queried.
An array of providers (no `auto`) queries each in parallel and returns one merged, deduplicated list, judge-ranked by relevance unless `rerank: false`; a provider that fails becomes a note instead of failing the call.
