# Decision layer

Native transport, login credentials and privacy are shared with existing OMP judgments. See [Shared judgment system](judgment.md) for `/login typesafe`, migration and the `judgment.enabled` master switch.

The decision layer is a policy-controlled subsystem for bounded Choice, ordinal Score, and Noul (0–1) questions. The manual advisory path additionally supports native Box image localization; automatic feature policies remain Choice/Score/Noul only. It is not a chat provider and does not replace the main model. Policies build evidence, validate answers, and decide whether an answer may be proposed or applied; failures return the policy's fallback.

**Nothing is activated by default:** `decision.backend` and all feature modes, including `manual`, are `off`. Privacy defaults to `full-context`. Offline/deterministic operation needs no vendor credential and makes no network request.

## Availability and enabling

The decision API provides deterministic/completion/TypeSafe backends, settings, and `/decision` diagnostics. Installed integrations include skill suggestions and bounded preloading, progressive discovery, tool contract preflight, subagent routing, semantic stop and verification advice, memory/search reranking, optional recall selection, tool-result triage, injection warnings, turn triage, declared workload branches, and eval helpers. The declared `closedSet` slot does not install a runtime caller.

Configure global settings with `omp config set` or the global `config.yml`; there is no decision settings panel. Completion-backed features need an existing chat provider and the small-model role (or an explicit feature model). The native `typesafe` backend uses the configured `judge` role and each candidate's own credentials, without requiring an unrelated chat model or a provider named TypeSafe. Start with shadow/suggest before choosing automatic application.

```sh
# Backend: completion uses existing provider credentials; deterministic is offline.
omp config set decision.backend completion

# Skills: suggestions; progressive presentation applies to new sessions only.
omp config set decision.skills.mode suggest
omp config set decision.skills.variant progressive

# Routing: configure resolvable role aliases; explicit model selections still win.
omp config set task.routingProfiles '{"mechanical_edit":"@smol","investigation":"@task","cross_file_refactor":"@task","review":"@task","vision":"@task"}'
omp config set decision.subagentRouting.mode automatic

# Stop screen: exact evidence remains authoritative; semantic findings are advisory.
omp config set features.unexpectedStopDetection evidence
omp config set decision.advisorScreen.mode suggest

# Rerank: reorder memory/search/research evidence without deleting candidates.
omp config set decision.rerank.mode automatic

# Triage: only real user turns with auto thinking and a controllable effort ladder.
omp config set decision.turnTriage.mode suggest

# Eval/tool: independent exposure gates, sharing the manual policy slot.
omp config set decision.manual.mode suggest
omp config set decision.eval.enabled true
omp config set decision.tool.enabled true
```

Completion uses validated categorical choices for skills, routing, turn triage, and stop-screen progress; it does not invent confidence or probabilities. Stop continuation still requires a corroborating Noul. TypeSafe retains its distribution-confidence gates. Rerank consumes independent Nouls with either semantic backend. The deterministic backend cannot answer these semantic questions and falls back to existing behavior.

**Setting only the backend never activates a feature.** `decision.backend off` disables the layer, including per-feature overrides; exact evidence stop screening remains independent. Eval helpers return visible abstentions when disabled, and the decision tool is not registered unless its separate flag is enabled. None of these flags invokes a decision without a caller.

Modes:

- `off`: return the existing policy fallback without building decision state.
- `shadow`: evaluate without applying a proposed action.
- `suggest`: return a proposal, not an applied action; presentation is the caller's responsibility.
- `automatic`: allow the policy's applied result, subject to its authority and validation.

A backend/feature pair without a threshold-table entry is restricted to shadow. `/decision status` calls table entries “experimental thresholds configured”; this does **not** mean their thresholds have been empirically validated. Skills support completion without interpreting model-reported confidence as calibrated confidence. Project settings may lower a global feature mode, never raise it (an absent global mode means `off`). Privacy and TypeSafe endpoint/credential settings are trusted-global.

### Backends

| Backend         | Behavior                                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `off`           | No evaluation.                                                                                                                                                                                                                                                                                         |
| `deterministic` | Local normalized exact matching and lexical BM25 Choice ranking. No model, network, or credential. Abstains on Score/Noul/Box, image/header requests, and unsupported semantic judgments; reports no model confidence. |
| `completion` | Uses the caller's model registry and existing model credentials, with `decision.<feature>.model` or `@smol` by default. Structured answers use only a synthetic response tool; model-reported confidence/probabilities are discarded. No separate TypeSafe credential required. Currently one attempt. Rejects Box, image assets, and native request-header options. |
| `typesafe` | Lazy, non-streaming native judge-role/SystemOne adapter. Supports Choice (at most 255 candidates), Score (2–10 levels), Noul (no confidence field), and manual advisory Box with images on compatible routes. Preserves each candidate's API, provider, wire selector, endpoint, auth, and headers in configured native-only order. Reads credentials at call time; no startup probe or chat fallback for unsupported native features. |

For native evaluation, select `decision.backend typesafe`, configure the `judge` model role and authenticate its providers, then enable a feature mode. `/login typesafe` and the standard `TYPESAFE_API_KEY` fallback apply when the selected candidate uses TypeSafe; third-party candidates use their own AuthStorage route. The selected role candidate, not legacy decision-level TypeSafe model/endpoint/credential settings, governs native dispatch. Shared judgment enable/privacy controls still apply. For completion, configure an existing model provider and `modelRoles.smol` or an explicit feature model.

### Manual images, structured content, and Box

JS/Python eval `judge` and batch helpers accept `assets` and explicit `headers`; `decide` exposes them through the existing manual entry. Instructions and criterion entries accept a string, object, array, or `null` with nested finite JSON values. Noul criteria are optional, and Score results preserve structured legends. Eval and direct-tool assets are base64 `png`/`jpg`/`jpeg` maps; the native library separately supports `Blob` multipart images.

Box requires `options=[]`, no criteria or levels, a visible image, and the explicit `TypeSafe-Danger-Zone-Images: true` request header. Its validated coordinates have finite normalized strict extents and native scalar confidence (`confidenceKind: "native"`), never a probability distribution or fabricated completion confidence. Only `manual` recommend policies may request it; the tool still returns `authority: "advisory"` and `applied: []`. Choice/Score retain their existing distribution gates, and Noul still has no confidence.

[TypeSafe's documented image support](https://docs.typesafe.ai/images.md) covers JEV 1.13 and 1.14; Box needs JEV 1.14 or a compatible third-party model. Images and Box remain experimental, not production-ready. `TypeSafe-Danger-Zone-Long-Context: true` separately opts a request into the documented 262k context limit instead of 64k total/32k per question; neither header is enabled automatically.

All manual inputs retain existing enable, privacy, redaction, size, deadline, recursion, concurrency, breaker, spend, validation, and provenance gates. Images are tier-3 evidence and count against the state-byte budget; their bytes are kept outside text redaction. Completion and deterministic backends reject native-only fields rather than silently dropping them.

Cache identity covers body assets, ordered header entries (including case-insensitive last-wins overrides), and every configured native fallback connection. Moving JEV aliases anywhere in that chain and dynamic-header routes bypass the in-memory decision cache; binary `Blob` assets bypass synchronous caches. Stored/logged identities contain header digests, not raw header secrets. Provenance keeps the actual producer in `modelVersion` and can additionally report the selected `api`, `provider`, and wire `requestedModel`.

Typesafe decisions also use the shared persistent judgment answer cache (keyed per model), so an identical question over an identical state is answered without a provider call across turns and sessions. Each billed attempt is journaled as `model_usage`, checked against and charged to the session tree's cost gate, and emitted as a `judgment` telemetry span, as for every other judge consumer.

## Skill suggestions and progressive discovery

Enable local, credential-free suggestions:

```sh
omp config set decision.backend deterministic
omp config set decision.skills.mode suggest
```

Each actual user request may receive one `decision-skill-hint` at the conversation tail. The system prompt and registered skill catalogue do not change. `suggest` supplies only names as advice. `shadow` computes and journals proposals after the foreground boundary without delivering a hint; `off` does neither.

To supply the selected procedures before the main model's first request, enable automatic loading in trusted global settings:

```sh
omp config set decision.skills.mode automatic
```

`automatic` uses structured selected skill IDs, not parsed hint text, to preload full bodies and their validated `requiresSkills` closure. Bodies use the existing non-user `skill-prompt` format and are appended at the conversation tail; they do not rewrite the cacheable system prefix, claim a user invocation, run a skill's scripts, or grant tool permissions. Tracked `skill-prompt` bodies already present in the active context (including the current explicit skill invocation and mandatory preloads) are not duplicated. If compaction removes them, later selections can preload them again.

Optional preloading is atomic: an unreadable file, invalid dependency graph, or rejected plugin-root containment check leaves the existing advice/discovery path available rather than injecting an incomplete procedure. The batch is bounded to 64 KiB of rendered messages, 32 skills including dependencies, and a separate 1,000 ms local-loading deadline. Over-budget bodies are not silently truncated. Cancellation, stale turns, catalogue replacement, and a lower effective feature mode cannot publish staged automatic bodies. These limits do not replace existing explicit or mandatory loading behavior.

The deterministic backend recognizes exact names and punctuation-normalized mentions, not semantic description matches. Semantic selection sizes its candidates to the judge: when the whole non-hidden catalogue fits one request of the `judge` role's primary model (half its catalog `judgment-state-tokens` at about 60 tokens per skill, and its `judgment-questions-max` less the two gates), every skill is judged, lexical matches first; otherwise lexical retrieval cuts the shortlist to that size, excluding hidden and common-word-only matches. Backends that advertise no judge limits keep the fixed cap of 64. Either way the candidates are trimmed to `decision.skills.maxStateBytes` rather than abstaining. Referential follow-ups may add bounded, labeled task context. Explicit names and their dependencies remain pinned. One bounded batch judges each candidate's usefulness independently alongside the applicability gates, so uncertainty about a single winner cannot veto other useful skills. At most three ambient candidates advance to independent excerpt-fit checks. Descriptions appear once per stage; excerpts contain at most 700 Unicode characters. Stages share one deadline, and thresholds remain experimental rather than measured accuracy guarantees.

In `automatic`, the exact or fit stage's decision record lists the skills it delivered as `applied`. In `suggest` and `automatic`, the first `skill://` read of each skill after a user turn writes a provisional `decision-outcome` record against that turn's final skill decision: `read_suggested_skill` when the judge suggested it, `read_unsuggested_skill` otherwise. These records are a precision/recall proxy for the judge and are not written when skill logging is off.

To shorten the initial prefix in **new sessions**:

```sh
omp config set decision.skills.variant progressive
```

With skill mode `suggest` or `automatic`, progressive presentation renders only `alwaysApply: true` summaries, their declared `requiresSkills: [exact-name, ...]` dependency closure, and fixed catalogue discovery guidance. Mandatory bodies are preloaded at the user boundary. Missing dependencies, cycles, malformed declarations, or a missing skill reader keep roster presentation and appear in `/decision status`. No skill is removed from the loaded registry or `includeSkills`; explicit `/skill:name`, `skill://name`, and existing autoload access remain available. A session freezes its variant, including across resume; changing the setting takes effect for the next new session.

A hidden skill (`hide: true`, `disable-model-invocation: true`, or matched by `skills.manualSkills`) is never a progressive root, even with `alwaysApply: true`: it is not listed or preloaded on its own account. A listed skill may still require one through `requiresSkills`, which lists and preloads it as part of that closure.

`read skill://` lists non-hidden names and descriptions in pages. `read skill://?q=<query>` searches the full loaded catalogue locally. Follow `nextCursor` using `skill://?cursor=<nextCursor>` (preserve `q` for searches) until `coverageComplete` is true. The cursor rejects a changed catalogue or query. Hidden skill bodies remain explicitly readable but are not ambient discovery results. A progressive request with no reliable shortlist emits only the discovery escape-hatch line at the tail; timeout or abstention never re-discloses the full roster.

`/decision status` shows roster and progressive skill-block token estimates using the current tokenizer, plus the bound and next-session variants. These are local estimates, not billed-token savings; mandatory bodies, hints, decision calls and discovery turns cost additional context.

### Rerank model role

Judges answer one question per candidate and lose precision as candidate texts grow; a rerank model scores every candidate against the request in one call. Assigning `modelRoles.rerank` to a catalog `rerank` model (any Cohere/Voyage-style `/rerank` endpoint, declared with `api: openrouter-rerank`) changes up to two consumers:

- **Skill selection** (opt-in, `decision.skills.ranker: rerank` in the global `config.yml`; default `judge`): the reranker replaces the broad judge stage. It scores up to 256 non-hidden skills (`name: description`, lexical matches first) against the request (first 2,000 characters, plus follow-up context), and the top three scoring at least 0.3 go to the unchanged judge fit stage, which still decides whether a procedure applies. On skill descriptions the judge ranks at least as well; the reranker trades a little recall for a shorter path.
- **Evidence rerank** (`decision.rerank.mode` `suggest` or `automatic`): memory, web search and research passages are ordered by rerank relevance instead of the judge's relevance, answer, staleness and contradiction questions.

```yaml
# config.yml
modelRoles:
  rerank: voyage/rerank-2.5
# models.yml
providers:
  voyage:
    baseUrl: https://api.voyageai.com/v1
    apiKey: VOYAGE_API_KEY
    models:
      - id: rerank-2.5
        api: openrouter-rerank
        cost: { input: 0.05, output: 0, cacheRead: 0, cacheWrite: 0 }
```

The role runs only when assigned; it never inherits another role. `retry.fallbackChains.rerank` adds further rerank candidates. Any failure (HTTP error, an incomplete ranking, abort), an unassigned role, or `decision.privacy.mode` `local-only`/`no-network` falls back to the judge path. Requests omit `top_n`: endpoints such as Voyage's reject it. Rerank endpoints bill query tokens once per document, so a skill call costs roughly 256 times the query's tokens; the cost is journaled under the `rerank` role and charged to the session cost gate.


## Subagent model selection

Task, eval `agent()`, and workpool model fields share these controls:

- Omit `model` to let Jev classify the assignment. `task.routingProfiles` maps the category to a host-configured role; `task.routingConservativeProfile` handles unavailable or advisory-only classification.
- Use any configured model-role alias such as `@task` or `@frontend` to select that role directly, independently of `task.routingProfiles` and without classification overriding it. An explicit request takes precedence over `task.agentModelOverrides`; agent frontmatter does not override host routing.
- Use `@default` for the live parent's exact provider route and effective effort, including reasoning off. This is not `modelRoles.default`, and it never falls back to another model.
- Use `@best` for `modelRoles.best`, or `slow` when absent, or `review` when neither is configured. `/agents model @best provider/model:effort` changes this role for the current session without editing saved settings.

`agent` selects an instruction/tool profile; `model` selects its model role. Task and eval agent guidance list the configured role-to-model mappings, including effort. Match a user-named model to that list rather than guessing an agent name or role; if none matches, report the missing role configuration instead of substituting a different model. The special `@default` selector always means the live parent, not the saved default-role mapping.

Named roles use only their configured candidate chains. Automatic routing may additionally use the conservative role and then the live parent; `@best` prefers the live parent before the conservative role. These alternatives honor `retry.modelFallback` and explicit empty-chain opt-outs. Raw provider/model selectors and arrays are not generated model-field inputs.

The host checks authentication, scope, capabilities, cached exhaustion/cooldowns, and bounded fresh usage health before publishing a primary. Unknown quota is not exhaustion, but failed telemetry never clears a known block. Dispatch rechecks availability; recoverable failures stay inside the authorized chain, while policy violations remain terminal. Fresh-session recovery is bounded and forbidden after tool execution or visible assistant output.

Accepting a configured role does not make its backend a coding worker: native judge, web-search, and image-generation models still require their dedicated interfaces unless their configured chain contains a tool-capable chat model.

Workpools revalidate each batch, including reused workers. Explicit preferences survive reuse and cold revival; otherwise the host classifies the new assignment. `shadow` logs only and `suggest` adds non-binding metadata; neither overrides explicit selection.

## Tool contract preflight

Tool preflight prepares authoritative documentation before the main model's first request for each actual user turn. It is off by default. It never rewrites the native tool array, hides unselected tools, generates executable arguments, or authorizes execution. Registered native tools keep their existing schemas; this feature targets tool commands (omp's own discoverable tools and the tools of connected MCP servers that omp mounts as bash commands) and explicitly opted-in Code Mode discovery servers.

```sh
omp config set decision.backend typesafe
omp config set decision.tools.mode automatic
```

The local path retrieves up to 64 enabled tool commands from names, descriptions and required argument names; it needs the active `bash` tool, through which commands are documented (`--help`) and dispatched. The same judgment first asks whether the task needs any candidate's documentation at all (calling one or needing its parameters, rather than conversation, explanation, or work the top-level tools cover); below an experimental 0.35 no ranked candidate is selected, and `automatic` records the reason `not_needed`. Otherwise independently judged relevance and candidate-set sufficiency use experimental 0.7 thresholds. At most eight local contracts are selected, each delivering the command's full `--help`. A tool the request names explicitly as a backticked exact name (`` `name` ``) bypasses unnecessary inference and remains pinned if optional ranking abstains or the gate closes; a bare word such as `debug` never pins. `deterministic` only recognizes those explicit names; `completion` and `typesafe` use the shared decision backend. The classifier cannot enable a disabled tool, and missing capabilities remain discoverable.

Skills and tools share bounded, labeled task context for referential follow-ups. Independent selections run concurrently. Optional skill bodies and new tool contract messages share a **64 KiB** loading budget; existing mandatory and explicit skill-loading behavior remains unchanged. Each tool contract is capped at **16 KiB**, including its framing; oversized contracts are omitted, not truncated. Contracts are deduplicated against tracked active-context messages by identity and content/schema revision, and can be reloaded after compaction removes them. The cacheable system prefix stays unchanged.

`off` does no preflight work. `shadow` runs local decision-layer evaluation without delivering contracts; it deliberately does not make Code Mode discovery calls. `suggest` supplies names as advisory context and may perform explicitly authorized remote ranking, but never fetches full Code Mode stubs. `automatic` loads selected authoritative contracts. The default deadline is 4,000 ms with no retry; local and remote preparation share that deadline, capped at 30 seconds for this preflight path. Cancellation, settings/privacy changes, registry replacement, or schema changes before delivery discard staged contracts. Decision-origin recursion and advisor-session restrictions apply to remote discovery as well as local ranking.

### Bifrost / Code Mode

Remote discovery calls require a separate **trusted-global** server opt-in. Merge this into the global config, not project config:

```yaml
decision:
   backend: typesafe
   tools:
      mode: automatic
      codeModeServers:
         - bifrost
```

Names identify existing connected MCP servers. No new endpoint or credential is configured here. Up to two unique servers are considered. The adapter resolves the existing permission-wrapped `listToolFiles`, `readToolFile`, and `executeToolCode` definitions and checks their actual connected schemas. It requires `query`/`limit` discovery arguments and batched `fileNames` reads. An old schema is reported as `unsupported_schema`, not called with unsupported arguments.

The adapter invokes only `listToolFiles(query, limit=8)` and, for a valid ranked shortlist in automatic mode, `readToolFile(fileNames)`. It **never invokes `executeToolCode`**. The shared TypeSafe backend must be enabled and privacy must allow full-context routing; the query is redacted and capped at 2,048 characters. A too-long query skips automatic remote discovery rather than silently dropping constraints. Callers must separately operate Bifrost's authenticated rank service; its existing access filters, catalogue revision checks, rate/concurrency limits and TypeSafe configuration remain authoritative.

Only canonical ranked per-tool paths with valid model/catalogue provenance and decimal relevance at least `0.7` are eligible for automatic stub loading. Empty or low-relevance shortlists leave ordinary discovery available. Unranked/full-listing fallback, server-level listings, errors, non-text content, responses above 128 KiB, or missing requested definitions do not enter the prompt. Selected stubs form one bounded contract per server with the exact dispatcher schema; Python stub names are not separately registered native functions.

OMP's local classifier retains the decision-layer spend/cache/breaker controls. Bifrost can attach a versioned `# Decision accounting:` record containing actual/requested model, token counts and estimated cost from the native rank response. OMP records known usage separately from attempts with missing or invalid accounting; unknown is never reported as zero, and document reads are not counted as inference. `/decision tools` displays partial known totals and the unknown count. Remote usage is not charged again to the local backend ledger, and the local tool spend cap does not enforce the remote service's budget. Remote discovery still revalidates authorization/catalogues on each turn; identical loaded contract text is not duplicated.

### Delivery diagnostics and evaluation boundaries

`/decision tools` lists branch-local delivered preflight records. `/decision status` shows the most recent record. Records include local candidate count, selected IDs, loaded/reused/omitted contracts, injected bytes, preparation latency and fallback reasons. They omit request text, contract bodies and credentials, and honor `decision.tools.log` (or inherited `decision.log`). Classifier proposals remain distinct from these synchronous delivery records. These are not provider-billed token savings or task-success measurements.

Code Mode contract guidance encourages deterministic filtering/aggregation of intermediate results while preserving errors, exit status, source IDs, contradictory evidence and retrievable originals. This change does **not** install automatic result deletion, semantic summarization, embedding retrieval, skill-declared tool dependencies or a production task-quality benchmark. Those remain separate work, to be justified by measured real-task results rather than synthetic accuracy claims.

## Optional context and verification consumers

These consumers remain off until explicitly configured and use the existing judgment privacy, deadline, recursion and fallback controls:

- `decision.contextSelect.mode`: selects optional Hindsight/Mnemopi recall items before their existing formatter runs. Automatic mode may omit assessed irrelevant items; suggest mode retains the original set. Empty or overlong queries retain the original set. Errors, explicit contradictions, over-limit candidates and candidates with unexamined text tails remain. This does not prune user instructions, tool-call pairs, frozen mental models or arbitrary transcript messages.
- `decision.toolResultTriage.mode`: adds bounded, ephemeral advice about recent results requiring attention. Raw results and their pairing remain unchanged.
- `decision.injectionScreen.mode`: adds advisory warnings about instruction-like content in tool results. It is not a security boundary and grants no permissions. Independent result screens run concurrently; stale or cancelled advice is discarded.
- `decision.verification.mode`: reviews final verification claims against existing stop evidence when `features.unexpectedStopDetection=evidence`. It can request review, never execute checks or force continuation. Exact interruption/approval/credential/wake rules win. Verification shares the four-second stop budget and cannot replace the incumbent result with a silent verdict.
- `decision.workloadBranch.mode`: controls declared `decide`/`when` steps described in [Workloads](../../../docs/workloads.md). Only automatic mode may apply a gated choice; all other modes and abstentions use the author's explicit fallback. No decision generates executable arguments or changes the declared DAG.

## Selection evaluation

`bun scripts/eval-skill-task-context.ts` runs the deterministic synthetic retrieval replay. An explicit `--cases file.json --live` uses the configured backend and authoritative skill files; it requires automatic skill mode, enabled judgments/backend and logging, without changing configuration. Input is `{ "skills": [{ "name": "...", "description": "...", "filePath": "..." }], "cases": [{ "id": "...", "request": "...", "history": [], "expected": ["skill-name"] }] }`.

The report distinguishes supplied/synthetic cases, decided negatives, skipped evaluations and abstentions. It includes selection precision/recall, per-call latency, observed usage, cache hits and model versions; cached results are not charged again. Missing labels/usage remain unknown. These are selection measurements, not task-completion accuracy, calibrated thresholds or provider-billed savings.

## Global settings

All paths below begin with `decision.`.

| Suffix                            | Default                         | Meaning                                                                                                                                              |
| --------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend`                         | `off`                           | `off`, `deterministic`, `completion`, or `typesafe`; global off switch.                                                                              |
| `privacy.mode`                    | `full-context`                  | `no-network`, `local-only`, `metadata`, or `full-context`; see privacy notes below.                                                                  |
| `privacy.completionRecipients`    | `[]`                            | Allowed completion recipients: exact `provider/model` or `provider/*`. Empty means unrestricted. Trusted-global.                                     |
| `typesafe.baseUrl` | `https://api.typesafe.ai` | Legacy trusted-global compatibility origin; selected native role-candidate endpoints remain authoritative. |
| `typesafe.apiKeyEnv` | `TYPESAFE_API_KEY` | Legacy trusted-global environment-variable compatibility input; prefer the selected provider's AuthStorage login. |
| `typesafe.apiKey` | unset | Deprecated trusted-global config credential; migrate explicitly with `omp judgment migrate-auth` rather than adding a second decision-layer secret. |
| `typesafe.model` | `jev-1.13.0` | Legacy compatibility selector, not a replacement for `modelRoles.judge`. Actual native candidates determine wire/producer validation and alias caching behavior. |
| `typesafe.retryableStatuses` | `[408,429,500,502,503,504,529]` | Legacy compatibility setting; the selected native transport owns bounded retries within the entry deadline. |
| `circuitBreaker.failureThreshold` | `3`                             | Consecutive failures before opening a feature/backend breaker.                                                                                       |
| `circuitBreaker.cooldownMs`       | `60000`                         | Delay before half-open probes.                                                                                                                       |
| `circuitBreaker.halfOpenProbes`   | `1`                             | Half-open probe allowance.                                                                                                                           |
| `maxDepth`                        | `0`                             | Decision nesting limit; zero disallows nested decisions.                                                                                             |
| `maxSpawnDepth`                   | `1`                             | Guard limit for decision-caused subagent depth.                                                                                                      |
| `log`                             | `decisions`                     | `off`, `decisions`, or `verbose`.                                                                                                                    |
| `eval.enabled`                    | `false`                         | Enables manual `decide()`/`rank()` helpers in Python and JavaScript eval.                                                                            |
| `tool.enabled`                    | `false`                         | Registers the advisory agent-facing `decide` tool.                                                                                                   |

`full-context` permits excerpt/free-text evidence; secret redaction still runs. `metadata` rejects evidence above metadata tier (unclassified evidence is treated as free text). `no-network` prevents either model-consuming backend. `local-only` also blocks both TypeSafe and completion: completion has no trusted way to establish that a configured model is local. The deterministic backend remains usable under either restriction. A recipient allowlist controls model identities, not where a provider processes data.

## Per-feature settings

Every feature in the budget table has the same block at `decision.<feature>.*`:

| Suffix          | Default   | Meaning                                                                                                                                         |
| --------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `mode`          | `off`     | `off`, `shadow`, `suggest`, `automatic`; independently enabled.                                                                                 |
| `backend`       | `inherit` | Global backend, or explicit `off`/`deterministic`/`completion`/`typesafe`; cannot override global `off`.                                        |
| `model`         | `""`      | Completion model selector override; empty uses its default.                                                                                     |
| `deadlineMs`    | table     | Total entry deadline, including state preparation and concurrency waiting.                                                                      |
| `retries`       | table     | Extra attempts permitted within the same deadline; TypeSafe owns its retry/backoff loop. Completion currently does not retry.                   |
| `maxStateBytes` | table     | Serialized state byte limit.                                                                                                                    |
| `concurrency`   | table     | Maximum concurrent evaluations for this feature.                                                                                                |
| `spendCapUsd`   | table     | Stop new model calls once reported/estimated feature spend reaches this amount; zero disallows model calls. Not a hard billing cap.             |
| `fallback`      | table     | `existing`, `deterministic`, or `none`; resolved policy preference. The calling policy supplies the actual fallback, not an alternate provider. |
| `log`           | `inherit` | Global level or `off`/`decisions`/`verbose`.                                                                                                    |

### Default budgets

Byte counts are exact bytes, not tokens. Every row defaults to mode `off`, backend/log `inherit`, and model `""`.

| Feature            | Deadline ms | Retries | State bytes | Concurrency | USD cap setting | Fallback      |
| ------------------ | ----------: | ------: | ----------: | ----------: | --------------: | ------------- |
| `skills`           |        4000 |       1 |      200000 |           1 |            0.25 | existing      |
| `tools`            |        4000 |       0 |      120000 |           1 |            0.25 | existing      |
| `turnTriage`       |        2600 |       0 |       40000 |           1 |            0.25 | existing      |
| `subagentRouting`  |        2600 |       1 |       24000 |           4 |            0.25 | existing      |
| `advisorScreen`    |        2600 |       1 |       60000 |           1 |            0.25 | existing      |
| `workloadBranch`   |        2000 |       1 |       60000 |           2 |            0.50 | existing      |
| `rerank`           |        2600 |       1 |      400000 |           2 |            0.50 | deterministic |
| `contextSelect`    |        1500 |       1 |      400000 |           1 |            0.50 | existing      |
| `toolResultTriage` |         800 |       1 |       60000 |           2 |            0.25 | existing      |
| `verification`     |        1500 |       1 |      120000 |           1 |            0.25 | existing      |
| `closedSet`        |         500 |       1 |       24000 |           2 |            0.10 | none          |
| `injectionScreen`  |         800 |       1 |      120000 |           2 |            0.25 | existing      |
| `manual`           |        2600 |       1 |      120000 |           1 |            0.25 | none          |

The core enforces the entry deadline signal; backends must respect that same signal/deadline. Retries never receive a fresh deadline. Before a model call, the core compares the backend's reported feature spend (aggregate spend if unavailable) with `spendCapUsd`. Costs are recorded after calls, not reserved: in-flight calls and retries may overshoot the cap. TypeSafe estimates cost from reported input tokens at a vendor-claimed $0.042 per million input tokens, with output free; this is not an invoiced price. Missing usage does not establish zero cost and cannot provide complete accounting. Do not treat the cap as provider-side billing enforcement. Declaring a feature, fallback, or spawn-depth setting does not install its consuming integration.

## Inspection

The slash command is read-only:

| Command                           | Output                                                                                                                                                                                                    |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/decision` or `/decision status` | Backend, privacy, global log level, configured non-off features and budgets, threshold-entry status, cache counters, global-breaker warning, and decision/outcome record counts. No network health probe. |
| `/decision log`                   | One summary line per decision in the current session journal, oldest first; all recorded decisions, not a limited recent window.                                                                          |
| `/decision dump`                  | JSON array of the current session's decision records. Outcome records are counted by status but not included in this dump.                                                                                |

There are no `/decision enable`, `reset`, or evaluation subcommands. Change configuration through `omp config` or the config file. No records is normal when features are off or no caller invokes the decision API. Decision and later outcome records are separate; a missing outcome is not a successful outcome.

## Turn triage (auto-thinking)

Turn triage extends the existing auto-thinking classifier; it never switches the
main-session model. It runs only for real user turns with `auto` thinking and a
controllable effort ladder. The existing `ultrathink` override remains authoritative.

After configuring a backend, enable one mode:

```sh
omp config set decision.backend completion
omp config set decision.turnTriage.mode shadow
# Or: omp config set decision.turnTriage.mode suggest
# Or: omp config set decision.turnTriage.mode automatic
```

Completion uses the configured small-model role and needs no TypeSafe key.
TypeSafe uses the same modes with its normal credential configuration. The
deterministic backend abstains on this semantic three-question policy and retains
the existing classifier. `decision.turnTriage.mode off` retains the legacy path,
including classifier calls for short utterances.

When enabled, slash/bang-prefixed commands and exact `hi`, `hello`, `hey`, `ok`,
`okay`, `continue`, or `yes` utterances bypass classification and keep effort.
Other requests send the tiny-preprocessed prompt, compact previous user and
assistant text, todo counts, active tool names, and the previous assistant's
error flag. The feature deadline (default 2600 ms) is inside the existing 4000 ms
auto-thinking deadline.

- `shadow`: retain legacy effort; defer the decision and journal its agreement
  with legacy effort. No model-visible hint.
- `suggest`: retain legacy effort and append a nonbinding `decision-triage-hint`.
- `automatic`: choose only within the model's supported ladder, clamped by
  `providers.autoThinkingMaxEffort` and the session effort ceiling.
- Ambiguity or a high clarification Noul preserves current effort and appends a
  one-line clarification suggestion in suggest/automatic mode.
- Failure, timeout, invalid output, or abstention falls back to legacy classification.

Hints are conversation-tail custom messages, not system-prefix changes. Noul
uses its probability directly, never a confidence value. Completion accepts
validated categorical answers without inventing distribution confidence;
TypeSafe uses the versioned confidence/margin thresholds in the policy.
