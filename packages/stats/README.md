# @oh-my-pi/omp-stats

Local observability dashboard for AI usage statistics.

## Features

- **Session log parsing**: Reads JSONL session logs from `~/.omp/agent/sessions/`
- **SQLite aggregation**: Stats storage in `bun:sqlite`, with hourly rollups so any range queries in milliseconds
- **Live web dashboard**: Opens instantly, ingests sessions in the background (newest first) and streams progress and updates to the page
- **Incremental sync**: Only processes new/modified log entries; a watcher re-syncs transcripts as they are written
- **Chunked ingestion**: Bulk SQLite writes retain canonical source/pricing metadata, cross-transcript first-writer ownership and ledger exclusions; tool calls are paired with same-pass results before insertion
- **Unified usage sources**: Reconciles local and fleet OMP transcripts, AgentsView sessions and Bifrost requests without counting the same request twice
- **Session and project APIs**: Lists metadata-only sessions across hosts, parent/subagent relationships and canonical projects, including zero-request AgentsView sessions and Supervisor sessions whose transcripts are no longer available

## Metrics Tracked

| Metric | Calculation |
|--------|-------------|
| Tokens/s | `output_tokens / (duration / 1000)` |
| Total prompt | `input + cache_read + cache_write` (dashboard display; output excluded) |
| Cache Rate | `cache_read / (input + cache_read) * 100` |
| Cache Savings | `(uncached prompt cost - actual prompt cost) / uncached prompt cost * 100` |
| Error Rate | `count(stopReason=error) / total_calls * 100` |
| API-equivalent estimate | Sum of token usage priced with the matching public API rate card |
| Avg Latency | Mean of `duration` |
| TTFT | Mean of `ttft` (time to first token) |

Cache Rate leaves cache writes out of the denominator, so it is not the share of all prompt tokens served from cache. For that, compute `cache_read / (input + cache_read + cache_write)` from the token totals in `omp stats --json`. The status line's `cache_hit` segment uses the formula with writes, over the main agent's turns since the last compaction or reset.

Request and error totals describe canonical model attempts, not failed user tasks. Separate `model_usage` entries for judge fallback candidates remain distinct attempts: an earlier candidate's error still counts even when a later candidate succeeds and the overall judgment completes successfully. HTTP attempt IDs recorded as retries of the same canonical request remain non-additive gateway observations; real journaled model attempts are not suppressed as retries.

Canonical headline failures and session/project `failedRequests` count only `stopReason=error`. Cancellations (`stopReason=aborted`) are separate from failures; session/project `successfulRequests`, `failedRequests` and `abortedRequests` partition their requests. Request tables label aborted requests **Aborted**, even when cancellation text is present, and label errors **Failed**, even when no error text is available. Free-form gateway and remote error text is intentionally not retained.

All canonical requests and gateway observations share one catalog-backed pricing resolver. Positive recorded source costs win; a subscription's recorded zero is not a free API request. Exact public catalog cards are preferred, followed by exact Bifrost-published cards in the coding agent's discovery cache for gateway routes (`catalog-gateway`), then established pricing peers. This introduces no static price overrides or live discovery calls. Explicit Perplexity internal codes and Warp marker suffixes borrow a public card only when the normalized version and mode resolve to an exact priced catalog model; unresolved subscription selectors stay unpriced with an alias-specific reason.

A catalog row explicitly priced at zero is known-free only when its model or route is marked free. Confirmed zero-token attempts without a positive source charge have `no-usage` provenance. Terminal failures/cancellations with no usage on either observation and no charge also count as no-usage, while retaining their failure outcome; successful streams missing usage stay unknown. Exact `<synthetic>` transcript placeholders are `non-billable`, not provider charges, and retain their recorded counters. Missing exact IDs, prices, required token counters or scheduled-price timestamps remain unpriced, with a reason; no model-family or dated-snapshot guesses are made. Estimates describe API-equivalent usage, not the user's bill.

Canonical `input` (`totalInputTokens` in the API) remains **uncached** prompt input; cache reads and cache writes are stored in their own buckets and never folded into it. Cache-heavy Claude traffic therefore records a tiny `input` beside large cache buckets, for example `input` 2, `cache_read` 151,640 and `cache_write` 2,827. The dashboard labels that bucket "Uncached input" (including the Costs component it prices) and shows **Total prompt** = uncached input + cache reads + cache writes, each counted once and without output, on Overview, Models, Providers, Requests, Sessions and trace spans — 154,469 for that request. Token-mix bars keep the four separate buckets, so the total prompt is never added as another segment. Gateway prompt counts already include cached input; they are shown as reported and never summed with cache again. Total prompt is computed in the client from existing fields: stored rows, API payloads, cost math and the cache rate are unchanged, so no repricing, reingest or rollup rebuild is required.

## Usage

### Via CLI

```bash
# Start dashboard server (default: http://localhost:3847)
omp stats

# Custom port
omp stats --port 8080

# Print summary to console
omp stats --summary

# Output as JSON (for scripting)
omp stats --json
```

Dashboard startup reuses a compatible dashboard already listening on the requested port. An older identified dashboard can be replaced; a foreign holder or one too busy to answer the identity probe is never killed on a probe timeout, and a new dashboard uses a free ephemeral port instead. Use the returned URL/port rather than assuming `3847`; repeated in-process starts reuse handles by both requested and bound ports.

The first sync after upgrading may spend up to a minute optimizing an existing stats database. Back up the database before applying migrations or rebuilding derived indexes.

The dashboard answers to its `--host` name, IP addresses, `localhost`, single-label names, and `.localhost`, `.local`, `.internal`, `.home.arpa`, `.lan`, `.home`, `.corp`, `.localdomain` and Tailscale `.ts.net` names. Any other host name (for example a reverse proxy's or tunnel's domain) is refused to block DNS rebinding unless listed in `OMP_STATS_ALLOWED_HOSTS`; a `*.` entry allows that domain's subdomains:

```bash
OMP_STATS_ALLOWED_HOSTS=stats.example.com,*.trycloudflare.com omp stats --host 0.0.0.0
```

### Programmatic

```typescript
import { getDashboardStats, syncAllSessions } from "@oh-my-pi/omp-stats";

// Sync session logs to database
const { processed, files } = await syncAllSessions();

// Get aggregated stats
const stats = await getDashboardStats();
console.log(stats.overall.totalCost);
console.log(stats.byModel[0].avgTokensPerSecond);
```

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/stats` | Overall stats with all breakdowns |
| `GET /api/stats/models` | Per-model statistics |
| `GET /api/stats/folders` | Per-folder/project statistics |
| `GET /api/stats/timeseries` | Hourly time series data |
| `GET /api/stats/sources` | Additive canonical usage totals grouped by source |
| `GET /api/stats/unpriced-models` | Remaining unpriced requests grouped by canonical model, upstream provider and route, with counts, tokens and reasons |
| `GET /api/stats/gateway` | Non-additive gateway observations and attribution |
| `GET /api/stats/sessions` | Metadata-only sessions across sources and hosts, with usage and tool summaries |
| `GET /api/stats/sessions/:id` | One session, its subagent tree, requests, tools and non-additive gateway observations |
| `GET /api/stats/projects` | Canonical project rollups across hosts and worktrees |
| `GET /api/events` | Server-sent live status: sync progress, data version, rollup backlog |
| `GET /api/status` | Current live status (same shape as the events) |
| `POST /api/sync` | Start a background sync; progress arrives on `/api/events` |

### Source filters and observations

Source-aware stats endpoints accept `?source=omp`, `?source=agentsview`, `?source=gateway` or a comma-separated combination such as `?source=omp,agentsview`. Omitting `source` selects all canonical sources. An empty value, literal `all` or an unknown source returns HTTP 400. `range` accepts `1h`, `24h`, `7d`, `30d`, `90d` or `all`; the default is `24h`.

Stats endpoints also accept `?route=direct`, `?route=bifrost` or an encoded ordered path such as `?route=bifrost%E2%86%92team-gateway`. Provider identifies the serving provider, including subscription/reseller or custom providers; `bifrost` and `team-gateway` are gateway hops, never providers. Model IDs omit transport/provider prefixes. Requests preserve `rawProvider` and `rawModel` for drill-down, plus `route`, `costProvenance` (`source`, `catalog-public`, `catalog-gateway`, `catalog-free`, `no-usage`, `non-billable`, `unpriced`) and `pricingReason`. Requests and Models expose route columns and filters; provider/model breakdowns group the canonical identities.

```bash
curl 'http://localhost:3847/api/stats?range=7d&source=omp,agentsview'
curl 'http://localhost:3847/api/stats/sources?range=all'
curl 'http://localhost:3847/api/stats/gateway?range=24h&source=omp'
```

`/api/stats/sources` returns `{sources: [...], unjournaledGateway: {...}}`. Each canonical source row has `source`, `totalRequests`, priced/unpriced request counts, input/output/cache/total token counts, `totalCost`, `estimatedRequests`, `unknownTokenRequests` and `lastIngestedAt`. These rows partition canonical messages and can be summed. `unjournaledGateway` separately reports excluded journaled-client observations with `additive: false`, request/token/cost totals, `unknownTokenRequests` and `unpricedRequests`; it is **never added** to `sources[]` or canonical totals. Unknown token/cost measurements remain null rather than becoming measured zeros. The dashboard and `omp stats --json` include both fields; `--summary` prints pricing coverage by source.

`/api/stats/gateway` returns `view: "gateway"` and `additive: false`, with `totals`, latency/upstream-latency summaries and breakdowns by client, virtual key, canonical provider/model, upstream status and `byRequestClass`. Source and route filters use the linked, retry-linked or promoted message's identity, falling back to the gateway observation; unmatched requests are attributed to source `gateway`. Thus `?source=omp` observes requests represented by OMP messages rather than filtering the gateway transport itself. Totals and every breakdown identify `linkedRequests`, `retryRequests`, `gatewayOnlyRequests`, `pendingRequests` and `unjournaledRequests`; resolved API-equivalent costs for those subsets are `linkedCost`, `retryCost`, `gatewayOnlyCost`, `pendingCost` and `unjournaledGateway.totalCost`. Original recorded charges remain separate pricing inputs. Retry and excluded subsets belong to this all-facts transport view, never to canonical usage. Unknown usage is reported separately; unavailable counters and unresolved prices remain null. Both endpoints apply `range` to request timestamps. Latency percentiles are nearest-rank `p50`/`p95` in milliseconds. **Do not add gateway observations or their non-additive subsets to canonical source totals.**

Gateway-only requests promoted into canonical usage map `cancelled`, `canceled` and `aborted` upstream statuses to `stopReason=aborted`, and `error`, `timeout` and `timed_out` to `stopReason=error` (case-insensitive). Other statuses preserve the source stop reason, defaulting to `stop` when absent. Raw upstream status remains separate and unchanged; linked canonical requests retain their authoritative local outcome. The Gateway view's `clientSideFailureAfterGatewaySuccessRequests` intentionally counts both local errors and aborts after upstream success, not just headline failures.

On schema upgrade, previously settled gateway-only promotions with stale cancellation/error outcomes are queued once for ordinary reconciliation, which updates them in place and invalidates their existing rollup hours. Linked canonical outcomes and retry observations are not rewritten.

### Sessions and canonical projects

`/api/stats/sessions` and `/api/stats/projects` return `{items,total,limit,offset,hasMore}`. Both accept the existing `range`, `source` and `route` filters plus comma-separated `host`, `agent`, `model`, `provider` and `tool`; `tool` keeps sessions that called one of the tools and narrows their tool counts to them. `project` accepts a canonical project ID or `unknown`. `q` searches session titles (up to 256 characters). `limit` defaults to 50 and is bounded to 1–200; `offset` defaults to 0.

Session sorts are `startedAt` (default), `endedAt`, `duration`, `requests`, `tokens`, `cost`, `title` and `toolErrors`. Project sorts add `name` and `sessions`, default to `cost`, and do not accept `title`. Each project also reports `topModels`: its busiest models by canonical requests (at most five). `order=asc|desc` defaults to `desc`; ties are stable and unknown timestamps/names sort last. Invalid filters or pagination return HTTP 400.

Sessions include their authoritative source/origin, host/agent, parent ID, bounded title, canonical project with raw cwd, timing, additive request/token/cost/provenance counts, models/routes, tools/errors and available AgentsView outcome/health metadata. A child session's usage is not folded into its parent, so summing session rows does not count children twice. Sessions with no requests remain discoverable; gateway requests without an actual session identity remain in the gateway observation API rather than becoming fabricated sessions.

The detail endpoint returns `{session,subagentTree,cycleSessionIds,requests,tools,gateway}`. Requests and non-additive gateway rows are independently paginated with `requestLimit`/`requestOffset` and `gatewayLimit`/`gatewayOffset` (maximum 200); no transcript text, tool arguments or results are returned.

Project identity uses normalized git remote first, then a known git root, then cwd. Known remotes correlate across hosts/worktrees; path-only identities stay host-scoped, and unknowns are not guessed from virtual-key names or directory basenames. Explicit gateway project identities can resolve through factual remote aliases; an unresolved opaque identity has no invented display name or cwd. `/api/stats/projects` rolls up canonical session usage by that identity.

```bash
curl 'http://localhost:3847/api/stats/sessions?range=all&host=farm,business&sort=cost&limit=50'
curl 'http://localhost:3847/api/stats/sessions/SESSION_ID?range=all&requestLimit=100'
curl 'http://localhost:3847/api/stats/projects?range=all&sort=cost'
```

## Data Storage

- **Session logs**: `~/.omp/agent/sessions/` (JSONL files)
- **Stats database**: `~/.omp/stats.db` (SQLite)

Synchronization fetches file metadata and saved cursors in bounded batches and overlaps transcript reads, including on macOS without worker threads. Statistics and cursors commit atomically; unchanged files are skipped, and interrupted batches are retried without double-counting usage.

Full reconciliation replays scan every transcript. Unchanged transcripts retain their indexed rows while missing or stale records and unfinished links are repaired; modified transcripts are rebuilt. A temporarily unreadable transcript is retried on the next sync even if its size and modification time stay unchanged. Parsing discards message bodies after extracting statistics rather than retaining entire decoded transcripts.

Range queries read `message_rollup` / `tool_rollup` / `session_rollup`, maintained from the raw tables: triggers mark touched hours and transcripts dirty (from any omp process), and the dashboard re-rolls them newest-first in short transactions. Reads stay exact by aggregating the few dirty hours raw; during an initial build the header shows the indexing backlog.

## External Usage Sources

The dashboard can import metadata-only JSONL spools alongside local transcripts. Set `PI_STATS_SOURCES_DIR` to the spool root; the default is `~/.omp/stats-sources`. Missing source directories are optional: they neither prevent local statistics from loading nor retract previously imported usage.

```text
~/.omp/stats-sources/
  agentsview/YYYYMMDD.jsonl
  agentsview/.snapshot.json
  bifrost/YYYYMMDD.jsonl
  hosts/<host>/ledger.jsonl
  hosts/<host>/.snapshot.json
  supervisor/ledger.jsonl
  supervisor/.snapshot.json
```

Both sources use stable `source_id` values. AgentsView records identify a session and message ordinal; Bifrost records contain flattened request metadata, including provider/model, session scope, token counters, cost, timing, status, retries and fallback index. Timestamps are normalized to epoch milliseconds, including ISO timestamps and SQLite UTC date strings. Imports are idempotent across repeat syncs and restarts; incomplete final JSONL lines wait for the next append. Replayed Bifrost IDs update changed metadata and usage rather than adding duplicate requests, while retaining their first ingestion time.

AgentsView day files are full snapshots with durable per-file message ownership. A complete replacement retracts messages absent from that file only when no other spool file still owns them; intentionally removed day partitions release their ownership too. Retractions commit together only after every current partition is newline-complete. Partial replacements retain prior ownership across restarts, and ordinary JSONL appends remain incremental.

The exporter atomically publishes `agentsview/.snapshot.json` last, listing `{version:1,files:[{name:"YYYYMMDD.jsonl",size,sha256}]}`. The importer requires the listed files, sizes and SHA-256 hashes to match before accepting a publication; an unmatched, malformed or incomplete snapshot leaves prior usage intact. `files:[]` explicitly commits an empty dataset. Missing directories, or a missing guard after a guarded publication, never mean an empty dataset. Manually supplied spools without a guard use complete files in an adopted directory as their snapshot; an empty, never-adopted directory alone cannot erase older cached usage. Unchanged syncs reuse persisted cursors and validated file metadata rather than rereading all historical rows. Older cached AgentsView data acquires ownership on its first complete snapshot, not when the optional source is absent.

During the one-time ownership migration, unowned cached rows are retracted only after all previously recorded AgentsView spool roots supply complete snapshots. An absent older root therefore cannot lose its cached usage while another root is imported.

Host ledgers use the same guarded publication convention under `hosts/<host>/`. A missing or interrupted host publication preserves its last complete snapshot. Each version-1 row has `schema_version: 1` and `kind: "session"`, `"message"` or `"tool"`, carrying session/parent IDs, host, agent, project/cwd metadata, bounded title, request identity and usage, or tool name/outcome. Assistant text, tool arguments and results are never exported. AgentsView also exports session rows, including sessions with no messages, retaining bounded titles, parent relationships, outcome/health, compaction and tool-failure/retry/churn metadata.

Supervisor job records are a separate, guarded metadata-only snapshot. Valid recorded session UUIDs remain discoverable even after transcripts or captured logs are gone. The collector uses only bounded job titles, machine/cwd, model selection, timestamps, parent/root IDs and job status; it never exports prompts, reports or captured log bodies. Repeated/resumed jobs share one session UUID. Empty or invalid session IDs do not become sessions, and no requests, token usage, costs or tools are manufactured.

### Exactly-once accounting

- Local OMP transcripts are authoritative, followed by host OMP ledgers, then AgentsView usage. Ownership is deduplicated by the normalized session UUID, not a host path or machine label. AgentsView's Bifrost mirrors are skipped; overlapping AgentsView session metadata may enrich the authoritative session without adding duplicate requests. Other AgentsView sessions use `agentsview:<session_id>`, keyed by message ordinal. Identity discovery reads the real session header even after prepended title metadata, preserving original parent scopes when transcripts move.
- Supervisor metadata has lower priority than actual OMP transcripts, host transcript ledgers and AgentsView facts. It can fill missing session metadata, never erase or replace existing usage, and never by itself marks a gateway client as journaled. Its public origin is `supervisor`, while its source remains `omp`.
- An explicit `gatewayRequestId` from an assistant message or native `model_usage` entry links to the identical Bifrost request ID before token/time/model heuristics. `gatewayRequestIds` additionally retains earlier retry attempts as non-additive gateway observations: one result-producing attempt owns the canonical request, and retries never create duplicate canonical usage. Explicit session, host, parent, agent, project and purpose gateway metadata takes precedence over legacy inference; an opaque project ID is not guessed into a path or display name.
- Bifrost requests remain in `gateway_requests` for observation. Inference calls, including embeddings, image/audio/video and decision requests, are eligible for canonical usage; management calls such as model listing, model retrieval and health checks are not. Explicit in-progress statuses (`processing`, `pending`, `queued`, `in_progress`, `running`, ignoring case/whitespace) wait until terminal; null, unknown and timeout statuses are retained. Exact matching requires exact prompt/output counts and timestamps within 15 minutes, within a known session scope when provided. OMP-prefixed UUIDs and per-transcript aliases resolve to the same scope. Scoped non-native matches do not require model equality. Without a gateway scope, non-native model IDs must match after optionally removing one known transport namespace from the authoritative message (`openai`, `anthropic`, `factory`, `factory-droid`, `Drex`, `Classifier`, `ExperientalLabs`, `typesafe`, `gemini`, `team-gateway`, `bifrost`); actual vendor/model namespaces and nested model IDs are preserved.
- A gateway prompt count includes cache reads and writes: `prompt_tokens = input_tokens + cache_read_tokens + cache_write_tokens`. Non-native requests choose the nearest eligible message with stable tie-breaking. Links remain one-to-one.
- Outside the mapped-client route below, exact native judge/decision matching uses native API and compatible provider identities, including known native transport proxies, **not model names**: Bifrost records the requested selector while the ledger records the answered model. Input and output counts must both be positive and match exactly, with the same scope/time rules. Exactly one eligible canonical candidate is required; two or more candidates remain ambiguous even if some are already claimed. No model alias map or model-name family heuristic is used.
- Native provider matching treats `opencode-zen` as a concrete upstream, not a transport proxy: heuristic pairs with `Drex`, `Classifier`, `typesafe` or `ExperientalLabs` are rejected in either direction. Actual `bifrost`/`team-gateway` transports remain compatible. Reconciliation revalidates the saved original provider identity and releases stale mismatches automatically; explicit request-ID ownership stays authoritative.
- After exact matches, an unmatched native gateway observation can enrich an all-zero local OMP `model_usage` journal entry instead of adding a request. New session-based zero-usage pairs require a nonempty gateway session ID resolving to the same known local scope, a compatible native API/provider and timestamps within 15 minutes; a contradictory known gateway scope never falls back to client matching. This session-based path requires known compatible outcomes (success/stop, error/error or cancellation/aborted). A proven scope follows the logical OMP entry across transcript rebuilds and fork/file moves. Unpaired zero entries remain canonical; assistant rows are never eligible.
- Without a gateway session scope, client identities are matched only to their configured hosts. `local` defaults to `OMP`. Set `PI_STATS_HOST_CLIENTS` to a comma-separated list such as `local=Desktop,worker=Build` to override or extend it.
- AgentsView native proof is an all-or-nothing optional spool contract: `is_model_usage` must be boolean `true`, `provider` must be nonempty, and `api` must name a native judgment API. Numeric `1` or incomplete identity fields retain the legacy assistant classification and cannot enable pairing. Outcomes are not identity proof: explicit `stop_reason` values are retained, including unknown outcomes; absence is stored as `unknown`, not invented success.
- Positive local native usage and charges remain authoritative when a pair is formed, even when gateway counters, charges or outcomes differ; `tokensFromGateway=false`. Only all-zero journals are enriched (`isModelUsage=true`, `tokensFromGateway=true`). Prompt and completion counters establish known generative usage; missing cache legs default to zero and a missing total is derived from the legs. An incomplete refresh cannot erase complete nonzero usage. Positive gateway charges win for enrichment; otherwise the shared resolver uses the canonical answered model or retains an unpriced reason. Original token counts, identity, pricing inputs and provenance are persisted and restored if enrichment is invalidated. Later authoritative positive local usage transitions an enriched pair to local accounting.
- Both accounting modes retain the canonical journal's source, entry identity, timestamp, answered model, raw recorded selector and local stop/error identity. Serving provider and route are normalized; an unknown upstream can be recovered from a paired gateway observation without guessing from the answered model. `gatewayStatus` separately exposes the raw upstream status, preserving its spelling/case and returning null when absent or unpaired; it never replaces the journal's `stopReason` or error message.
- An eligible unmatched terminal gateway request waits 30 minutes before becoming a canonical `gateway` message under `bifrost:<source_id>`, unless the journaled-client guard below excludes it. A later authoritative OMP or AgentsView message removes that promotion and takes its link. Corrected gateway metadata invalidates a stale link, updates an unmatched promotion in place, or removes the promotion when the corrected request now matches an authoritative message. A later local OMP session also removes any previously imported AgentsView mirror; reconciliation continues on subsequent syncs.
- Journaled gateway clients are detected per `virtual_key_name` from at least **20 exact canonical OMP/AgentsView links in the trailing 30 days**, with no linked-share or request-count denominator. Proof requires an existing `omp` or `agentsview` message with known, nonzero local usage, `tokens_from_gateway=0`, and exact normalized counters: `prompt_tokens = input_tokens + cache_read_tokens + cache_write_tokens` and `completion_tokens = output_tokens`. Any inference class or upstream outcome can prove identity; model names need not agree. Null counters, all-zero usage, mismatched pairs and gateway-enriched usage do not prove identity. Window boundaries are inclusive and future observations are excluded.
- A complete ingested host ledger supplies direct journal evidence for its configured gateway client.
- Automatically proven client identities persist in the source database across reconciliations and restarts. Once proven, a client stays automatically journaled while **any** existing canonical OMP/AgentsView link remains in the trailing **90 days**, regardless of usage availability, enrichment or outcome; it expires when that window contains none. A forced include alone never establishes automatic proof. After current links are resolved, unmatched chat, Responses and unknown-class requests for a journaled client are immediately excluded from canonical usage, including retroactive removal of existing gateway promotions. Linked messages remain canonical; later transcripts can still link excluded observations.
- Native SystemOne/decision requests and definitive non-chat inference (embedding, rerank, speech, transcription, image, video and OCR) remain eligible for canonical gateway usage even for journaled clients. Persisted `request_class` drives the `byRequestClass` breakdown. A mixed provider is not itself a native marker: generic ExperientalLabs chat stays guarded, while explicit decisions and known JEV/clef/clev identities remain native. Unknown request classes stay guarded; generic model names, token counts or missing session scope alone do not prove a call is auxiliary.
- Current `app`/`user_agent` exports provide no reliable title/smol purpose marker. An OpenCode app or user agent, a flash-lite model identity, token counts or session IDs alone do not identify auxiliary traffic. Ambiguous calls remain chat/Responses/unknown and stay excluded for journaled clients; the reserved auxiliary class requires an explicit purpose marker, not a heuristic.
- Set the string `stats.journaledGatewayClients` in coding-agent `config.yml`, or `PI_STATS_JOURNALED_GATEWAY_CLIENTS='OMP,Build,!Client'`: comma-separated virtual-key names opt in, `!Name` opts out, surrounding whitespace is ignored, and the last directive for a name wins. Resolution is **environment (including a defined-empty value) > setting > automatic policy**; the setting defaults to `""` (automatic only). An empty environment value therefore ignores configured directives without disabling automatic detection. Explicit include/exclude directives override automatic identity, including retained identities; opting out or expiration after 90 days without a canonical link allows eligible unmatched requests to promote after the usual 30-minute grace. Programmatic `journaledGatewayClients` / policy `config` overrides retain precedence over the environment, including an explicit empty string.
- Raw gateway `status` remains the upstream result (`success`, `error`, etc.). Independent `accounting_status` is `linked`, `retry`, `gateway`, `pending` or `unjournaled`; retries and excluded observations stay in `gateway_requests`, not in canonical totals. Request classification is stored separately in `request_class`.
- Canonical source totals are additive across `omp`, `agentsview` and promoted `gateway` messages. The complete gateway observation view is **not additive**: it also includes linked requests and excluded journaled-client observations. Neither gateway observations nor the separately exposed `unjournaledGateway` aggregate may be added to canonical totals.
- Unknown counters stay null in raw gateway metadata and cannot match a measured zero-token request. They still count as requests. Generative usage is known when prompt and completion are supplied; cache counters default to zero. Embedding and rerank usage may supply only input or total tokens and has zero completion. Canonical rows mark incomplete usage with `tokens_known=0` (`tokensKnown=false` in request data); missing components occupy structural zero buckets in numeric columns, **not measured zero usage or fabricated estimates**. Known components remain available, and AgentsView's `estimated` marker is preserved. Aggregates expose `unknownTokenRequests` separately.
- External and local missing charges are priced through the same exact catalog resolver. Original recorded cost inputs are retained separately from calculated costs, so repeat syncs and catalog updates can reprice estimates without turning an earlier estimate into a source charge. Every row is normalized and records its pricing provenance; genuinely free requests stay priced at $0, while unknown spend remains `cost_unpriced=1`. Source costs and incomplete token counts remain independent: positive recorded charges are retained even when token usage is unknown.

Raw message changes, including removal of superseded promotions and mirrors, dirty the existing rollups. Range queries remain exact while those hours are rebuilt.

### Read the exported data

Set `PI_STATS_SOURCES_DIR` to the directory containing your own metadata spools:

```bash
PI_STATS_SOURCES_DIR=/home/alice/.omp/stats-sources omp stats
PI_STATS_SOURCES_DIR=/home/alice/.omp/stats-sources omp stats --summary
PI_STATS_SOURCES_DIR=/home/alice/.omp/stats-sources omp stats --json
```

### Privacy

Import only trusted metadata. Session titles, paths, URLs, host identifiers and usage details can contain private information. Restrict access to both the spools and the dashboard.

## Dashboard

Pages: Overview, Models, Providers, Gateway, Costs, Sessions, Requests, Errors, Traces, Tools, Frustration, Projects and Gain. Sessions lists cross-host sessions with server-side filters (project, agent, provider, model, tool, title search), sort and pagination; a row opens a drawer with the subagent tree, requests with cost provenance, per-tool error rates and linked non-additive gateway rows. Projects lists canonical projects across hosts and opens their sessions. Costs ends with an Unpriced panel listing the remaining unpriced models and their reasons, and tool error counts on Tools open the sessions where the errors happened. `1`–`8` pick the time range; `g` then a letter jumps to a page. Every page revalidates when the live data version moves, so there is no refresh button.

The header's source filter (All, omp, AgentsView, Gateway; pick several to combine them) applies to every page and is kept in the URL beside the range, e.g. `#/overview?range=7d&source=omp,gateway`. Overview breaks the additive totals down by source with each source's last ingest time and notes excluded journaled-client gateway traffic, which is never added. The Gateway page is the non-additive transport view: clients and virtual keys, providers and models, upstream status, request classes, p50/p95 latency, linked, gateway-only, pending and excluded counts and observed costs, and client-side failures after gateway success. Traces, Frustration and Gain contain only omp data and show a notice instead while omp is filtered out.

## License

MIT
