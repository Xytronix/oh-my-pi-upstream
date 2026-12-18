# deep_research

Commissions a multi-source research report on one topic and returns cited markdown. Where `web_search` answers in seconds with a ranked source list, `deep_research` runs for minutes and returns synthesis.

## Parameters

| Parameter | Type | Description |
| --- | --- | --- |
| `topic` | string | The research objective. Written as an instruction, not a keyword query. |
| `provider` | enum | `auto` (default), `perplexity`, `parallel`, `firecrawl`, `xai`. |
| `depth` | enum | `quick`, `standard` (default), `deep`. |
| `resume` | string | Run id from a previous pending result; continues that run. |
| `timeout_seconds` | number | Wait before handing back a resumable run id (default 300, maximum 1800). |

## Engines

Most engines run behind a [Bifrost](https://github.com/maximhq/bifrost) MCP gateway, so they share one credential:

| Env | Purpose |
| --- | --- |
| `BIFROST_MCP_ENDPOINT` (or `BIFROST_MCP_URL`) | Gateway MCP URL, e.g. `https://gateway.example/mcp` |
| `BIFROST_MCP_API_KEY` (or `BIFROST_API_KEY`) | Virtual key with MCP grants for the research clients |
| `BIFROST_RESEARCH_PROVIDER` | Configured provider that carries Opera's research models (default `bifrost`) |
| `BIFROST_OPERA_RESEARCH_MODEL` | Pin Opera's model instead of choosing one by depth |
| `BIFROST_RAYCAST_RESEARCH_MODEL` | Pin Raycast's model instead of choosing one by depth |
| `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) | Gemini API key for the Deep Research agent. OAuth credentials are **not** accepted by the Interactions API |
| `GEMINI_RESEARCH_AGENT` | Pin the Deep Research agent id |

| Provider | Shape | Typical duration |
| --- | --- | --- |
| `perplexity` | Synchronous; numbered citations. `deep` adds scholarly sources. | ~15 seconds |
| `opera` | Synchronous chat completion. `quick` uses a web-grounded Neon chat model (no research quota); `standard` the minute tier; `deep` full ODRA. | 10 s – 5 minutes |
| `gemini` | Asynchronous; Google's Deep Research agent on the Interactions API. Citations arrive as Vertex grounding redirects, which are followed to recover the real publisher. | 2 – 10 minutes |
| `parallel` | Asynchronous (submit, poll, fetch); analyst-grade report. Metered. | 30 s – 15 minutes |
| `firecrawl` | Asynchronous; autonomous browsing agent. | 1 – 5 minutes |
| `raycast` | Synchronous; grounded chat through the Raycast shim. | 10 – 20 seconds |
| `xai` | Synchronous; web plus X (Twitter). | 1 – 3 minutes |
| `jina` | Synchronous; searches, then reads every hit in batches of five URLs and returns the passages that answer the topic. Gathers, does not synthesize. Deep keeps only hits whose page was read. | 5 – 30 seconds |
| `brave` | Synchronous; Brave Answers research (`Brave_Search.brave_answers` with `enable_research`). Limits scale with depth: quick 5 queries, 1 iteration, 60 s; standard (Brave's defaults) 20 queries, 4 iterations, 180 s; deep 50 queries, 5 iterations, 270 s; never past the run budget. Sources are the links in the answer, since research mode does not support citations. Explicit selection only; needs a Brave plan on the gateway that includes Answers. | 1 – 5 minutes |

`auto` walks the list in that order (skipping `brave`, which runs only when named) and advances past an engine that fails (exhausted credits, upstream outage), reporting each skipped engine as a note.

Gemini is reachable only through Google's Interactions API (`POST /v1beta/interactions` then polling `GET /v1beta/interactions/{id}`); `generateContent` — and therefore every OpenAI-compatible gateway route — rejects the agent with *"This model only supports Interactions API"*. The engine talks to Google directly with an API key for that reason.

Raycast grounds **any** of its models when the request carries `web_search`, which the shim maps onto Raycast's own `web_search_tool`. The engine always sends that flag, and the gateway forwards it for custom providers, so `BIFROST_RAYCAST_RESEARCH_MODEL` can point at any Raycast model. The defaults stay on the Perplexity-backed `sonar` models because they are purpose-built for search.

Opera is the exception to the MCP rule: its research offers are exposed as ordinary chat models (`Opera/deep-research`) by the gateway's opera-shim, so the engine issues a chat completion through the provider named by `BIFROST_RESEARCH_PROVIDER`. The `OperaNeon` MCP tool is not used — it drives a live Neon browser over CDP and fails on a headless host.

## Pending runs

Asynchronous engines outlive the caller's budget. When `timeout_seconds` elapses, the result is still a success: it carries the run id and, when the engine publishes one, a progress URL. Call `deep_research` again with `resume` set to that id to collect the finished report — the run continues server-side and has already been paid for.

## Configuration

`deep_research.enabled` (default `true`) controls whether the tool is offered to the model.
