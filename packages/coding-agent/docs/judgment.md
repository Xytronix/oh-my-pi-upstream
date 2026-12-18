# Shared judgment system

Native judgment calls from the policy decision layer and existing auto-thinking, Smart stop detection, git staging, and eval `judge()` callers use the same NativeJudge transport, trusted configuration, and AuthStorage credentials. The configured `judge` role and its native fallback order select each candidate's API, provider, model/wire selector, endpoint, authentication, and headers; third-party SystemOne routes do not need a provider named TypeSafe.

## Authentication and migration

Use `/login typesafe` to add or rotate TypeSafe credentials through the standard provider login flow. A stored login is sufficient for both the policy decision backend and existing judgment callers that select TypeSafe; a second API key in configuration is unnecessary. The standard `TYPESAFE_API_KEY` environment fallback remains supported by the auth resolver. Other native judge-role providers use their own configured AuthStorage credentials and endpoints.

Existing decision.typesafe.apiKey and custom decision.typesafe.apiKeyEnv credentials are compatibility inputs, not the preferred storage path. They are read at call time and produce a value-free deprecation warning. Migrate a legacy config credential explicitly:

```sh
omp judgment status --json
omp judgment migrate-auth --dry-run --json
omp judgment migrate-auth --json
omp judgment probe
```

Migration validates through AuthStorage.login, preserves existing accounts, and removes the legacy config credential only after login persistence succeeds. It does not rewrite model, endpoint or privacy preferences; existing aliases remain effective until explicitly replaced. Back up config and credential storage before operational migration. The command does not edit shell profiles: retire an obsolete TYPESAFE_API_KEY export separately after a probe with that variable unset confirms stored-login access. Dry-run does not validate the provider or mutate configuration. No migration occurs during ordinary startup. Status does not send an inference request; it refreshes the model registry, and a configured remote auth broker may be contacted for credential metadata.

Select the model through the `judge` role (`modelRoles.judge`) and preserve the desired configured fallback order. Per the [vendor API documentation](https://docs.typesafe.ai/api.md), `jev-1.14.0` and the moving `jev-preview` alias currently provide JEV 1.14, while `jev-latest` currently retains JEV 1.13.0 semantics. Nothing here changes an active model or fallback automatically. Exact pins require an exact documented response match; documented JEV aliases may resolve only to a matching concrete Jev version, not an unrelated model.

`omp judgment status` and `/decision status` report the resolved native `judge` role chain in attempt order (`chain=`), the chain every judgment caller dispatches through; `--json` adds each candidate's API and endpoint, plus the legacy TypeSafe credential source for migration. Probe is explicit: it sends one harmless numerical comparison through that same chain, reports the candidate that answered, the requested and actual model, evidence origin, token counts and latency, and enforces the shared enable/privacy controls. It is not an accuracy benchmark.

## Shared trusted-global settings

| Setting | Default | Behavior |
| --- | --- | --- |
| judgment.enabled | true | Master switch for legacy judgments and all policy decision backends. False leaves mechanical stop handling unchanged. |
| judgment.attemptTimeoutMs | 3000 | Positive integer latency cap per native judge-role candidate, including credential/header resolution, transport retries, and response reading. An explicit caller attempt budget may shorten it; the overall caller signal always wins. |
| judgment.hedgeAfterMs | 0 | Non-negative integer delay after which a still-pending native candidate is raced against the next available candidate when that one is explicitly configured (`modelRoles.judge` or `retry.fallbackChains.judge`); `0` disables. The first answer wins and the loser is aborted (its usage is still journaled); each attempt keeps its own deadline and cooldowns. |
| judgment.typesafe.model | jev-1.13.0 | Compatibility selector for standalone/legacy configuration; a selected judge-role candidate remains authoritative. |
| judgment.typesafe.baseUrl | https://api.typesafe.ai | Compatibility API origin; native role candidates retain their selected endpoints. |
| judgment.privacy.mode | full-context | Shared evidence/network policy for judge-role callers and explicitly selected policy backends. |
| judgment.privacy.completionRecipients | [] | Permitted explicit completion-backend identities, exact provider/model or provider/*; an empty array is unrestricted. This does not enable judge-role completion fallback. |

Canonical judgment enable/privacy settings take precedence over explicit decision aliases, and project configuration cannot override these trusted-global controls. Legacy model/endpoint settings and TypeSafe environment defaults remain compatibility inputs; they do not replace the model, endpoint, headers, or authentication of a selected judge-role candidate.

no-network prevents model-consuming decisions and judge-role calls; the deterministic decision backend remains available. local-only does not enable an on-device tiny/chat judge-role fallback: the native judge-role path requires full-context, including for locally hosted endpoints. metadata permits policy evidence explicitly classified at metadata tier or below, but not free-text judge-role network requests. full-context permits free-text evidence with secret redaction. Changing governing settings cancels in-flight native operations and prevents retry/fallback under the old privacy policy.

Feature modes remain opt-in and independently useful. `decision.backend=off` disables the additional decision features, not existing auto-thinking/git/eval judgment functionality. Use `judgment.enabled=false` for the shared master switch. The `judge` model role selects judgment candidates; per-feature decision backend settings choose policy evaluation mechanisms without bypassing shared privacy.

## Bounds and evidence provenance

NativeJudge owns the shared HTTP implementation for native judgment APIs. Authentication rotation, transient retries, bounded response reading and retry pauses share an absolute timeout and a total outbound-attempt limit. Policy callers pass their remaining deadline and attempt budget; an outer policy retry loop is not added. Requests refuse redirects and cap response bytes at 1 MiB. Remote HTTP error bodies are not reflected into authentication diagnostics.

Judge-role candidates get three seconds by default: System One calls are interactive, and this leaves room for ordered fallbacks within callers' broader deadlines while allowing headroom above typical subsecond responses. Set `judgment.attemptTimeoutMs` globally for slower native endpoints. Expiry aborts that candidate, journals a started provider attempt as `aborted` (not an account error), and tries the next configured native candidate. A timed-out route is skipped for 30 seconds by other judgments in the same session and registry, including newly resolved judges; without a session ID the cooldown belongs only to that judge instance. Cooldowns expire on subsequent dispatch and retain at most 64 session/route entries per registry or anonymous judge. Caller cancellation, its original timeout reason, and policy revocation remain terminal; account rejections retain their separate five-minute cooldown. Successful results, answer-cache identity, provenance, and confidence handling are unchanged.
Native client `TimeoutError` failures also start this cooldown when they arrive before the candidate's outer timer expires.

Local image fitting runs before the candidate timer and remains bounded by the caller/policy signal, so image preparation alone does not mark a provider unhealthy.

The policy adapter retains candidate and probability validation, pinned-model matching, spend accounting, recursion/concurrency limits, stale-state rejection and feature authority checks. Every configured judge-role consumer, generic ChainJudge, and standalone `@judge` selection uses only native judgment-API candidates in configured relative order, without appending a chat/tiny or active-session model. Eligibility is determined by API, not provider name, locality, or a JEV identity. Explicit AI TextJudge use and the explicitly selected decision completion backend remain separate from this role chain; neither is an implicit fallback, and unsupported native assets, headers, or Box are never dropped or coerced.

Judgment results distinguish the wire `requestedModel`, the pre-call route/cache identity, and the actual returned provider/model. Decision provenance keeps the actual producer in `modelVersion` and may additionally identify the candidate's `api`, `provider`, and `requestedModel`. Old native Choice/Score confidence remains distribution-derived; Box confidence is a native scalar (`confidenceKind: "native"` for Box-containing native results), not a distribution or completion self-report. Noul has no answer confidence. TextJudge answers remain categorical: one-hot values and confidence=1 describe parsing, not measured certainty. Text Nouls are binary; the structured completion policy backend retains its existing numerical semantics.

/decision status now describes threshold entries as experimental thresholds configured. Table presence is not empirical calibration. Shadow/suggest triage intentionally retains incumbent classification for comparison and may make both evaluations. Spend caps remain soft admission checks, not hard billing limits. No additional placeholder feature families are activated by this consolidation.

## Structured content and experimental images

Instructions and criterion entries accept `JudgmentContent`: a string, JSON object, JSON array, or `null`, with nested finite JSON values. Noul criteria may be omitted. Score has 2–10 ordered levels and preserves a returned structured `legend`; Choice has at most 255 options including any sentinel.

`JudgmentRequest.assets` maps reference strings to images. A JSON asset is `{ type?: "image", format: "png" | "jpg" | "jpeg", data_base64: string }`. Native library callers may instead provide `{ type?: "image", data: Blob, format? }`; the transport creates unique image parts and places an `application/json` request part first in multipart. Do not put a `Blob` in JSON state. Eval and direct tool calls use the base64 form because their bridge is JSON-only.

Every asset reference must occur in a state, instruction, or criterion string; matching also works inside a longer string, while object keys are not replaced. Repeated references expand the image repeatedly. Box takes no criteria and needs an image visible in shared state or its own instructions. Its answer is `{ type: "box", box: { top, bottom, left, right }, confidence }`, with finite coordinates and confidence in `[0, 1]`, `top < bottom`, and `left < right`.

Pass generic per-request headers through `JudgeOptions.headers` (JS eval's trailing options object or Python keyword arguments). They override model/default headers case-insensitively; selected authentication and request content type remain authoritative. Images or Box require the explicit `TypeSafe-Danger-Zone-Images: true` header. The separate `TypeSafe-Danger-Zone-Long-Context: true` header opts a request into 262k total/per-question context instead of the documented 64k total/32k per question. Neither header is enabled automatically.

[TypeSafe's image documentation](https://docs.typesafe.ai/images.md) describes image support on JEV 1.13/1.14 and [Box](https://docs.typesafe.ai/primitives/box.md) on JEV 1.14. Compatible third-party SystemOne models can use the same request options without JEV-specific naming restrictions; support depends on the selected server. Images and Box are experimental, not production-ready. Vendor image inputs need dimensions of at least 256 each and at least 78,400 pixels in total; a synthetic 280×280 PNG satisfies those minima. These are documented vendor capabilities and limits, not a claim of live vendor validation.

JavaScript eval example, using an existing synthetic image:

```js
const data = await Bun.file("synthetic-280x280.png").arrayBuffer();
const answers = await judge(
	{ photo: "synthetic-frame" },
	{ target: { type: "box", instructions: "Locate the rectangle in `photo`." } },
	{
		assets: { "synthetic-frame": { format: "png", data_base64: Buffer.from(data).toString("base64") } },
		headers: { "TypeSafe-Danger-Zone-Images": "true" },
	},
);
display(answers.target);
```

Python uses `await judge(state, questions, assets=assets, headers=headers)`; batch helpers accept the same shared fields alongside existing concurrency/retry/intent options. Manual `decide` preserves its enable/privacy/deadline/provenance safeguards and exposes Box only as advisory output with `options=[]`, no criteria/levels, and no automatic feature-policy action. See [eval](../../../docs/tools/eval.md) and [decide](../../../docs/tools/decide.md).

Request caches account for image content and ordered per-request headers; identities contain header digests, never raw credentials. Moving aliases anywhere in the native chain and dynamic-header routes bypass the in-memory decision cache. Binary assets are not synchronously cacheable. The persistent native answer cache adds digest-only request identity metadata without replacing existing model/instruction keys or raw Answer JSON: legacy rows and rows overwritten by older writers are re-evaluated, preserving rollback-reader compatibility. Partial cache misses retain only the assets referenced by shared state and unanswered questions, without rebilling already-cached image questions.



## Follow-up policies

Native judgment usage and policy spend estimates use the model catalog's reference pricing when the provider does not report a billed amount. A reported provider cost takes precedence; no second ledger event is added for policy raw-envelope evaluation.

Auto-thinking resolves a native near-tie downward only when the probabilities are valid, confidence is below 0.5, the two leading levels are adjacent, their combined mass is at least 0.8, their gap is at most 0.1, and the third level has at most 0.1. Broad uncertainty and non-distribution results do not trigger that downgrade. These are experimental policy constants, not calibrated accuracy measurements. Rich turn-triage retains its existing stronger confidence/margin gates and fallback behavior.

The optional `compaction.coverageCheck` consumer adds bounded advisory historical quotes after checking continued applicability against current history. It is off by default; see the compaction documentation for budgets and exclusions.

The optional `compaction.imageJudge` and `snapcompact.frameJudge` consumers choose which images to keep under a provider image cap and which tool results become Snapcompact frames, falling back to oldest-first and the deterministic planner on any failure. Both are off by default; see the compaction documentation.

## Private Bifrost discovery service

The auth-gateway exposes `POST /internal/judgment/tool-rank` only when a separate `judgment-rank.token` exists in the normal OMP config root. Its bearer token is mandatory even if chat serving uses `--no-auth`. Ranking resolves the configured OMP `@judge` through ModelRegistry and its ordered native fallback chain, using each candidate's own API, endpoint, wire selector, expected producer, headers and broker-backed AuthStorage credential. Legacy `judgment.typesafe.*` settings do not select this service's model or credential. Prompted chat/tiny workers and implicit session-model fallback are never used; locally hosted native endpoints follow the same API and privacy requirements. Explicit per-model inference routes are unchanged.

The version-1 wire contract accepts `{version, revision, query, candidates}` with up to 64 candidates containing `{id, server, name, description, parameters}`. Query length is limited to 2,048 characters and the body to 128 KiB. Each attempted native candidate independently judges relevance and pool sufficiency. Returned IDs are copied from the input, not generated by the model. A successful response retains `revision`, `candidates`, `sufficient`, `confidenceKind=distribution`, `usage` and `durationMs`, and carries `route` (selected canonical `provider/model`), `provider`, `api`, `requestedModel` (wire selector), `expectedResponseModel` (selected producer expectation) and `model` (actual returned producer). All four native APIs are supported: `typesafe`, `openrouter-decisions`, `workers-ai-systemone` and `openai-decisions`. OMP validates the actual producer against the selected candidate, including exact non-JEV producer IDs and documented JEV aliases; clients trust this authenticated validation boundary rather than imposing a JEV-only pin.

A 5.6-second absolute operation deadline (Bifrost's code-mode discovery waits 6 s), a per-candidate bound of `judgment.attemptTimeoutMs` while a configured fallback remains (including credential/header resolution), two concurrent requests and 60 inference admissions per minute bound service use. Provider failures, candidate timeouts, malformed/incomplete or out-of-range probabilities, non-distribution confidence and producer mismatches advance to the next configured native candidate while shared policy remains live. Caller cancellation, the overall deadline and policy revocation are terminal. The judgment master switch must be enabled and privacy must permit `full-context`; disabled providers are skipped rather than making TypeSafe a prerequisite. Role/fallback-chain, disabled-provider and privacy changes cancel in-flight work, with policy snapshots checked before each provider attempt, after results, and every 100 ms during inference; an unreadable policy cancels conservatively. Raw queries, candidate descriptions and credentials are excluded from operational logs. Missing configuration or exhaustion leaves the client free to use ordinary deterministic discovery. Do not expose this internal service outside the intended authenticated network.

`GET /internal/judgment/limits`, under the same token and policy gate, returns the sizing the current primary judge supports: `{revision, maxCandidates, maxQuestionsPerRequest, maxStateTokens, maxDescriptionChars, recommendedTimeoutMs, sharpBatch}`. `maxQuestionsPerRequest` is the primary's `judgment-questions-max` (1,024 when the catalog leaves it unassigned, 32 when no judge resolves); `maxStateTokens` and `sharpBatch` come from the `judgment-state-tokens` and `judgment-batch-sharp` axes (65,536 and 32 when unassigned). `maxCandidates` leaves room for the pool `sufficient` question, so a ranking at that size is one native request; it is advisory, and a larger admitted request is still judged in full, split as the judge requires. `recommendedTimeoutMs` echoes the 5.6-second ranking window. `revision` changes with the judge policy, the primary model or any limit. Identical rankings are answered from the shared native answer cache without a provider call.

`POST /internal/judgment/rank`, under the same token and policy gate, scores caller items for a server-defined purpose: one `noul` per item, using the server's own question and rubric for the purpose; callers never supply judge instructions. The version-1 request is `{version, purpose, query, context?, items, budgetMs?}`. Two purposes exist, each with `query` as the judge's task and its own admitted `context` keys (any other key refuses the request): `spotlight-lines` asks `Line <key>: does the agent need it now?` against Spotlight's line-relevance criteria, with `context` limited to `said`, `intent`, `commands`, `source` and `probe`; `search-results` asks `Result <key>: how relevant and useful is it for the query?` against a web-search relevance rubric (pages that answer the query outrank pages that only share its words), with items carrying a result's title, snippet and URL and `context` limited to `recency`. `web_search` provider fan-out ranks its merged results through `search-results`. Up to 4,096 items of `{id, text}` with unique ids up to 64 characters and text up to 131,072 characters, a query up to 8,192 characters, context fields up to 4,096 characters each and a 4 MiB body are admitted. `budgetMs` (default 5,000, clamped to 1,000-30,000) bounds the whole ranking from arrival, less a 250 ms margin. Each judge candidate splits the items into requests of at most its `judgment-questions-max` and `judgment-batch-sharp` items, filling at most half its `judgment-state-tokens` (so a large-context judge takes large chunks and hosted jev 32), and judges up to eight at a time. Any chunk without a probability for every one of its items, without distribution confidence or from the wrong producer moves the whole ranking to the next candidate, so a `200` answers `{version, scores, model, route, provider, api, requestedModel, expectedResponseModel, confidenceKind, usage, durationMs}` with every item id scored once by one judge. State is credential-redacted, answers come from the shared answer cache when repeated, and attempts are labelled `judgment-rank:<purpose>`. Eight concurrent requests and 600 admissions per minute are accepted; status codes follow `tool-rank`.
