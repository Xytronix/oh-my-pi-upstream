/**
 * Unified Web Search Tool
 *
 * Single tool supporting Anthropic, Perplexity, Exa, Brave, DeepSeek, Jina, Kimi, Gemini, Codex, Tavily, Kagi, Z.AI, SearXNG, and Synthetic
 * providers with provider-specific parameters exposed conditionally.
 */

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { type Api, type AssistantMessage, type AuthStorage, type Model, tokenUsage } from "@oh-my-pi/pi-ai";
import type { FileTouchingTool } from "../../tools/earlier-calls";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { formatAge, formatCount, prompt, truncate } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../../config/auxiliary-model-policy";
import { ModelRegistry } from "../../config/model-registry";
import { type RoleChainCandidate, resolveModelRoleValue, resolveRoleChain } from "../../config/model-resolver";
import { roleCandidatePool } from "../../config/model-roles";
import { settings, type Settings } from "../../config/settings";
import {
	cfgProvidersGatewaySearch,
	cfgProvidersSearchRerankEnabled,
	cfgProvidersWebKeyless,
	cfgProvidersWebSearchTimeoutSeconds,
} from "../../session/settings";
import type { CustomTool, CustomToolContext } from "../../extensibility/custom-tools/types";
import { evidenceDigestId, rerankEvidence, retrievalDecisionEntry, type EvidenceItem } from "../../decision/rerank";
import webSearchSystemPrompt from "../../prompts/system/web-search.md" with { type: "text" };
import webSearchDescription from "../../prompts/tools/web-search.md" with { type: "text" };
import { journalCompletion, type ModelUsageLedger } from "../../session/model-usage-journal";
import { resolveConfiguredModelTarget } from "../../session/role-models";
import { discoverSessionAuthStorage as discoverAuthStorage } from "../../session/auth-broker-config";
import type { ToolSession } from "../../tools";
import { throwIfAborted } from "../../tools/tool-errors";
import { resolveGatewayConfig } from "../gateway/bifrost-mcp";
import { type GatewaySearchEngine, gatewaySearchEnginesOf } from "./gateway-engines";
import { truncateForPrompt } from "../../tools/approval";
import {
	formatSearchProviderFailure,
	formatSearchProviderFailures,
	getGroundedSearchProvider,
	getSearchProvider,
	isSearchProviderExcluded,
	type SearchParams,
	type SearchProvider,
	type SearchProviderFailure,
} from "./provider";
import { rankXAIProviders, targetsX, xaiModelChain, xSearchAvailable, xSearchReachable } from "./providers/xai";
import { dedupKey, mergeRankedSources } from "./providers/public";
import { applyQueryConstraints, parseSearchQuery, scopeConstraints } from "./query";
import { isNativelyRankedSearchProvider, rerankSearchSources } from "./rerank";
import {
	DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS,
	getSearchProviderLabel,
	MAX_WEB_SEARCH_TIMEOUT_SECONDS,
	SEARCH_PROVIDER_ORDER,
	SEARCH_PROVIDER_PREFERENCES,
	SearchProviderError,
	type AnySearchProviderId,
	type ConfiguredSearchProviderId,
	type SearchCitation,
	type SearchFailureDetail,
	type SearchFanoutDetail,
	type SearchResponse,
	type SearchResultDetails,
} from "./types";

/**
 * Per-request provider override. Explicit selection is terminal — it bypasses
 * the configured chain and the credential gate that keeps keyless fallbacks out
 * of the auto chain, so the agent can reach a specific corpus (academic,
 * social, a named engine) instead of whatever ranks first.
 * `providers.webSearchExclude` still wins: an excluded provider is refused,
 * never queried. Configured gateway engines (`providers.gatewaySearch`) join
 * the built-in values. An array fans the query out to every listed provider in
 * parallel and merges their results; `auto` stays a single-value choice.
 */
function searchProviderSchema(engines: readonly GatewaySearchEngine[]) {
	const configured = engines.map(engine => `${engine.id} (${engine.description ?? engine.label})`).join(", ");
	const fanout = type
		.enumerated<readonly ((typeof SEARCH_PROVIDER_ORDER)[number] | ConfiguredSearchProviderId)[]>(
			...SEARCH_PROVIDER_ORDER,
			...engines.map(engine => engine.id),
		)
		.array()
		.atLeastLength(1);
	return type
		.enumerated<readonly ((typeof SEARCH_PROVIDER_PREFERENCES)[number] | ConfiguredSearchProviderId)[]>(
			...SEARCH_PROVIDER_PREFERENCES,
			...engines.map(engine => engine.id),
		)
		.or(fanout)
		.describe(
			`search provider for this request, or an array of providers (no auto) queried in parallel with merged, deduplicated results; overrides the providers.webSearch setting (default: auto = configured fallback chain). providers.webSearchExclude still applies${configured ? `. Configured gateway engines: ${configured}` : ""}`,
		);
}

function buildWebSearchSchema(engines: readonly GatewaySearchEngine[]) {
	return type({
		query: "string",
		recency: "'day' | 'week' | 'month' | 'year'?",
		"objective?": type("string").describe(
			"goal for this search beyond the query: which documents should rank first, which to exclude, and what facts to pull from them; sent to providers that rank by a goal (Exa, Parallel), ignored elsewhere",
		),
		limit: "number?",
		max_tokens: "number?",
		temperature: "number?",
		num_search_results: "number?",
		"provider?": searchProviderSchema(engines),
		"rerank?": type("boolean").describe(
			"rerank the merged results of a multi-provider array: Jina or a rerank model first, the judge as fallback (default: providers.searchRerank.enabled); a single provider's results keep its own order when the engine ranks them",
		),
	});
}

/** Web search tool parameters schema, built-in providers only */
export const webSearchSchema = buildWebSearchSchema([]);

export type SearchToolParams = typeof webSearchSchema.infer;

/** One-shot CLI search parameters. */
export interface SearchQueryParams extends Omit<SearchToolParams, "provider"> {
	provider?: AnySearchProviderId | "auto" | AnySearchProviderId[];
	/** Catalog selector for one-shot CLI searches. */
	model?: string;
}

/** Format response for LLM consumption. `notes` lead the output (e.g. relaxed-constraint warnings). */
function formatForLLM(response: SearchResponse, notes: readonly string[] = []): string {
	const parts: string[] = [];
	for (const note of notes) {
		parts.push(`Note: ${note}`);
	}

	if (response.answer) {
		parts.push(response.answer);
		if (response.sources.length > 0) {
			parts.push("\n## Sources");
			parts.push(formatCount("source", response.sources.length));
		}
	}

	for (const [i, src] of response.sources.entries()) {
		const age = formatAge(src.ageSeconds) || src.publishedDate;
		const agePart = age ? ` (${age})` : "";
		parts.push(`[${i + 1}] ${src.title}${agePart}\n    ${src.url}`);
		if (src.snippet) {
			parts.push(`    ${truncate(src.snippet, 240)}`);
		}
	}

	if (response.citations && response.citations.length > 0) {
		parts.push("\n## Citations");
		parts.push(formatCount("citation", response.citations.length));
		for (const [i, citation] of response.citations.entries()) {
			const title = citation.title || citation.url;
			parts.push(`[${i + 1}] ${title}\n    ${citation.url}`);
			if (citation.citedText) {
				parts.push(`    ${truncate(citation.citedText, 240)}`);
			}
		}
	}

	if (response.relatedQuestions && response.relatedQuestions.length > 0) {
		parts.push("\n## Related");
		parts.push(formatCount("question", response.relatedQuestions.length));
		for (const q of response.relatedQuestions) {
			parts.push(`- ${q}`);
		}
	}

	if (response.searchQueries && response.searchQueries.length > 0) {
		parts.push(`Search queries: ${response.searchQueries.length}`);
		for (const query of response.searchQueries.slice(0, 3)) {
			parts.push(`- ${truncate(query, 120)}`);
		}
	}

	return parts.join("\n");
}

/** Longest failure reason a fallback note quotes, the cap source snippets get; provider errors can carry whole response bodies. */
const MAX_FALLBACK_REASON_CHARS = 240;

/** Failed candidates as tool details record them and the fallback note quotes them: reason flattened and capped. */
function failureDetails(failures: readonly SearchProviderFailure[]): SearchFailureDetail[] {
	return failures.map(({ provider, error }): SearchFailureDetail => {
		const reason = formatSearchProviderFailure(error, provider).replace(/\s+/g, " ").trim().replace(/\.$/, "");
		return {
			provider: provider.id,
			label: provider.label,
			reason: truncate(reason, MAX_FALLBACK_REASON_CHARS),
			...(error instanceof SearchProviderError && error.status !== undefined ? { status: error.status } : {}),
		};
	});
}

/**
 * Note naming the candidates that failed before `served` answered. Without it a
 * fallback engine's results read as the preferred provider's, e.g. web pages
 * standing in for an X search.
 */
function fallbackNotes(failed: readonly SearchFailureDetail[], served: { label: string }): string[] {
	if (failed.length === 0) return [];
	return [`answered by ${served.label} after ${failed.map(f => `${f.label} failed (${f.reason})`).join(" and ")}`];
}

/** How long an engine that answered HTTP 429 is skipped by the automatic chain. */
const RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * Engines (`provider/id`) that answered HTTP 429, with when the automatic chain may
 * try them again. A keyless engine's free tier (Parallel, Exa) rate-limits for minutes,
 * so retrying it on every call only adds the 429's latency before the fallback answers.
 */
const rateLimitedUntil = new Map<string, number>();

function hasRenderableSearchContent(response: SearchResponse): boolean {
	if (response.answer?.trim()) return true;
	if (response.sources.length > 0) return true;
	if (response.citations?.length) return true;
	if (response.relatedQuestions?.some(question => question.trim())) return true;
	if (response.searchQueries?.some(query => query.trim())) return true;
	return false;
}

interface ExecuteSearchOptions {
	authStorage: AuthStorage;
	modelRegistry?: ModelRegistry;
	sessionId?: string;
	/** The session's active model; `web/hosted` searches through it. */
	sessionModel?: Model<Api>;
	settings?: Settings;
	signal?: AbortSignal;
	decisionSettings?: typeof settings;
	/**
	 * One-shot CLI catalog selector (`omp q --model`). Kept out of the tool arguments so a
	 * model-issued call cannot smuggle it in through an undeclared field.
	 */
	model?: string;
	/** Session journal each provider response's usage is billed to; unjournaled when omitted. */
	usageLedger?: Partial<ModelUsageLedger>;
}

/**
 * A provider response's token usage as an assistant message for the session's usage journal, or
 * `undefined` when the provider reported neither input nor output tokens. Search usage carries no
 * cache breakdown and no billed amount, so the cost is the catalog price of the reported tokens:
 * per-search fees are not in it, and a search-only engine without token rates prices at zero.
 */
function searchUsageMessage(
	model: Model<Api>,
	response: SearchResponse,
	duration: number,
): AssistantMessage | undefined {
	const reported = response.usage;
	if (!reported || (reported.inputTokens === undefined && reported.outputTokens === undefined)) return undefined;
	const usage = tokenUsage(reported.inputTokens, reported.outputTokens);
	// A provider's total can count token classes (reasoning, cached input) the split leaves out.
	if (reported.totalTokens !== undefined && reported.totalTokens > usage.totalTokens) {
		usage.totalTokens = reported.totalTokens;
	}
	calculateCost(model, usage);
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: response.provider,
		model: response.model ?? model.id,
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
		duration,
	};
}

function isHostedPlaceholder(model: Model<Api>): boolean {
	return model.provider === "web" && model.id === "hosted";
}

/**
 * Expand the `web/hosted` placeholder into models on the session's own
 * provider, which bill the credential the session already uses: first the
 * session model's cheaper `webSearchModel` swap, then the session model itself.
 * A swap the host does not expose is skipped; a failing swap falls through to
 * the session model. Left unexpanded when neither can search.
 */
function expandHostedCandidate(
	candidate: RoleChainCandidate,
	sessionModel: Model<Api> | undefined,
	pool: Model<Api>[],
): RoleChainCandidate[] {
	if (!isHostedPlaceholder(candidate.model) || !sessionModel) return [candidate];
	const swap = resolveConfiguredModelTarget(sessionModel.webSearchModel, sessionModel, pool);
	const distinctSwap = swap?.provider === sessionModel.provider && swap.id === sessionModel.id ? undefined : swap;
	const models = [distinctSwap, sessionModel].filter((model): model is Model<Api> => !!model?.webSearch);
	if (models.length === 0) return [candidate];
	return models.map(model => ({ ...candidate, model }));
}

/**
 * Route an X-only query (`from:` authors, every `site:` an X host) to an engine
 * that reaches X posts: credentialed xAI models first ({@link preferXAI}).
 * Without them, the gateway `x` engine leads as an explicit candidate, since
 * it refuses automatic admission for general queries.
 */
function preferXSearch(
	chain: RoleChainCandidate[],
	pool: Model<Api>[],
	modelRegistry: ModelRegistry,
	activeSettings: Settings,
): RoleChainCandidate[] {
	const xaiAllowed = !isSearchProviderExcluded("xai");
	if ((xaiAllowed && xSearchAvailable(modelRegistry)) || isSearchProviderExcluded("x") || !resolveGatewayConfig()) {
		return xaiAllowed ? preferXAI(chain, modelRegistry, activeSettings) : chain;
	}
	const isX = (model: Model<Api>) => modelKind(model) === "search" && model.id === "x";
	const x = pool.find(isX);
	return x ? [{ model: x, explicit: true }, ...chain.filter(candidate => !isX(candidate.model))] : chain;
}

/**
 * Move the chain's xAI-grounded candidates to the front, keeping their order,
 * or prepend {@link xaiModelChain} when the chain has none. Unchanged without
 * xAI credentials.
 */
function preferXAI(
	chain: RoleChainCandidate[],
	modelRegistry: ModelRegistry,
	activeSettings: Settings,
): RoleChainCandidate[] {
	const xai = chain.filter(candidate => candidate.model.webSearch === "xai");
	if (xai.length > 0) return [...xai, ...chain.filter(candidate => candidate.model.webSearch !== "xai")];
	return [...xaiModelChain(modelRegistry, activeSettings).map(model => ({ model, explicit: false })), ...chain];
}

/**
 * Move the chain's `web/<id>` candidate to the front, or prepend the pool's
 * as an automatic candidate when the chain has none.
 */
function preferWebEngine(chain: RoleChainCandidate[], pool: Model<Api>[], id: string): RoleChainCandidate[] {
	const isEngine = (model: Model<Api>) => model.provider === "web" && model.id === id;
	const listed = chain.filter(candidate => isEngine(candidate.model));
	if (listed.length > 0) return [...listed, ...chain.filter(candidate => !isEngine(candidate.model))];
	const model = pool.find(isEngine);
	return model ? [{ model, explicit: false }, ...chain] : chain;
}

/**
 * The `web` role pool plus a `web/<id>` search model per configured gateway
 * engine, so a `provider` selection and a `web/<id>` chain entry reach them
 * through the same candidate loop as catalog engines.
 */
function withGatewayEngines(pool: Model<Api>[], engines: readonly GatewaySearchEngine[]): Model<Api>[] {
	if (engines.length === 0) return pool;
	const template = getBundledModels("web").find(model => modelKind(model) === "search");
	if (!template) return pool;
	return [...pool, ...engines.map(engine => ({ ...template, id: engine.id, name: engine.label }))];
}

/** One provider selection as a chain walk takes it: a single id, `auto`, or omitted. */
type ChainSearchParams = Omit<SearchQueryParams, "provider" | "model"> & { provider?: AnySearchProviderId | "auto" };

/** A chain walk that produced a renderable response, with the notes that lead its text. */
interface ChainAnswer {
	kind: "answer";
	response: SearchResponse;
	notes: string[];
	failures: SearchFailureDetail[];
}

/** A chain walk without a renderable response: an error, or engines that answered only outside the query's scope. */
interface ChainMiss {
	kind: "miss";
	text: string;
	details: SearchResultDetails;
}

type ChainOutcome = ChainAnswer | ChainMiss;

type SearchToolResult = { content: Array<{ type: "text"; text: string }>; details: SearchResultDetails };

/** The per-provider transport ceiling from `providers.webSearchTimeoutSeconds`. */
function searchTimeoutMs(activeSettings: Settings): number {
	try {
		const configuredSeconds = cfgProvidersWebSearchTimeoutSeconds.get(activeSettings);
		if (Number.isFinite(configuredSeconds) && configuredSeconds > 0) {
			return Math.ceil(Math.min(configuredSeconds, MAX_WEB_SEARCH_TIMEOUT_SECONDS) * 1_000);
		}
	} catch {
		// Preserve the default for one-shot callers that do not initialize Settings.
	}
	return DEFAULT_WEB_SEARCH_TIMEOUT_SECONDS * 1_000;
}

/**
 * Walk the selected candidates (the configured chain, a `model` selector, or one explicit provider) until one
 * answers. `rerankSources` orders a multi-source answer through the decision layer's evidence reranker unless the
 * answering engine ranks its results itself; a fan-out branch leaves ordering to the merge.
 */
async function searchChain(
	_toolCallId: string,
	params: ChainSearchParams,
	options: ExecuteSearchOptions,
	rerankSources: boolean,
): Promise<ChainOutcome> {
	const { authStorage, sessionId, signal } = options;
	// The session's own settings (an ACP session's project, a subagent overlay) win over the process global.
	const activeSettings = options.settings ?? settings;
	const decisionSettings = options.decisionSettings ?? activeSettings;
	const modelRegistry =
		options.modelRegistry ?? new ModelRegistry(authStorage, undefined, { settings: activeSettings });
	const engines = gatewaySearchEnginesOf(cfgProvidersGatewaySearch.get(activeSettings));
	const pool = withGatewayEngines(roleCandidatePool("web", activeSettings, modelRegistry), engines);
	const requestedProvider = params.provider && params.provider !== "auto" ? params.provider : undefined;
	// An empty CLI selector counts as none.
	const selector = options.model || undefined;
	let candidates: RoleChainCandidate[];
	if (requestedProvider && requestedProvider !== "none") {
		if (isSearchProviderExcluded(requestedProvider)) {
			const message = `Web search provider ${requestedProvider} is excluded by providers.webSearchExclude.`;
			return {
				kind: "miss",
				text: `Error: ${message}`,
				details: { response: { provider: requestedProvider, sources: [] }, error: message },
			};
		}
		const selected = pool.find(model =>
			modelKind(model) === "search"
				? model.id === requestedProvider || model.provider === requestedProvider
				: model.webSearch === requestedProvider,
		);
		candidates = selected ? [{ model: selected, explicit: true }] : [];
	} else {
		candidates = selector
			? (() => {
					const resolved = resolveModelRoleValue(selector, pool, { settings: activeSettings });
					return resolved.model
						? [{ model: resolved.model, explicit: true, thinkingLevel: resolved.thinkingLevel }]
						: [];
				})()
			: resolveRoleChain("web", activeSettings, pool);
	}
	const parsedQuery = parseSearchQuery(params.query);
	let expanded = rankXAIProviders(
		candidates.flatMap(candidate => expandHostedCandidate(candidate, options.sessionModel, pool)),
		candidate => candidate.model,
		activeSettings,
	);
	// Only xAI and the gateway `x` engine reach X posts; X-only queries try them first even when the role prefers another engine.
	if (!selector && !requestedProvider && targetsX(parsedQuery)) {
		expanded = preferXSearch(expanded, pool, modelRegistry, activeSettings);
	}
	// Vertical engines: general engines index HN threads sparsely and late and
	// do not search filing text. A query whose every `site:` is Hacker News
	// (with or without a path), or EDGAR filings (`sec.gov/Archives`,
	// `efts.sec.gov`), tries that engine's API first. Other sec.gov pages
	// (rules, releases, bulletins) stay with the configured engines.
	if (!selector && !requestedProvider && parsedQuery.sites.length > 0) {
		const sites = parsedQuery.sites.map(site => site.toLowerCase().split("/"));
		if (sites.every(([host]) => host === "news.ycombinator.com")) {
			expanded = preferWebEngine(expanded, pool, "hackernews");
		} else if (
			sites.every(
				([host, path]) =>
					host === "efts.sec.gov" || ((host === "sec.gov" || host === "www.sec.gov") && path === "archives"),
			)
		) {
			expanded = preferWebEngine(expanded, pool, "sec");
		}
	}
	expanded = expanded.filter(candidate => {
		const providerId = modelKind(candidate.model) === "search" ? candidate.model.id : candidate.model.webSearch;
		return providerId === undefined || providerId === "none" || !isSearchProviderExcluded(providerId);
	});

	// Invariant across candidates; resolve once before walking the role chain.
	const timeoutMs = searchTimeoutMs(activeSettings);

	// Only a per-request selector reaches a keyless service once the user turned them off.
	const keylessAllowed = selector !== undefined || cfgProvidersWebKeyless.get(activeSettings);
	let keylessSkipped = false;
	const failures: SearchProviderFailure[] = [];
	let availableProviderCount = 0;
	let lastProvider: { id: string; label: string } | undefined;
	let failedResponseProvider: SearchResponse["provider"] = "none";
	const scope = parsedQuery.hasConstraints ? scopeConstraints(parsedQuery) : undefined;
	/**
	 * Engines that answered, but with nothing inside the query's scope directives. Also in
	 * `failures`, so an engine that answers later names them in its fallback note.
	 */
	const scopeMisses: { provider: SearchProvider; error: SearchProviderError }[] = [];
	// The tool result holds the text; this is the only place a search's tokens reach session totals.
	const journal = journalCompletion(options.usageLedger, { purpose: "web-search", usageOnly: true });
	for (const candidate of expanded) {
		if (cfgOffline.get(activeSettings)) {
			const activeProvider = options.sessionModel?.provider;
			// Search-only catalog entries use the synthetic "web" provider; their
			// backend is not the session's model endpoint, so do not infer a match.
			if (
				!activeProvider ||
				candidate.model.provider !== activeProvider ||
				modelKind(candidate.model) === "search"
			) {
				continue;
			}
		}
		let provider: SearchProvider | undefined;
		const candidateMeta = { id: candidate.model.id, label: candidate.model.name };
		lastProvider = candidateMeta;
		const engineKey = `${candidate.model.provider}/${candidate.model.id}`;
		const cooldownEnds = rateLimitedUntil.get(engineKey);
		if (cooldownEnds !== undefined && !selector) {
			if (cooldownEnds > Date.now()) {
				const minutes = RATE_LIMIT_COOLDOWN_MS / 60_000;
				failures.push({
					provider: candidateMeta,
					error: new Error(`skipped: rate-limited (429) within the last ${minutes} minutes`),
				});
				continue;
			}
			rateLimitedUntil.delete(engineKey);
		}
		try {
			const model = candidate.model;
			if (isHostedPlaceholder(model)) {
				if (!candidate.explicit) continue;
				throw new Error("The session model has no web search grounding.");
			}
			if (modelKind(model) === "search") {
				provider = await getSearchProvider(model.id, engines);
			} else if (model.webSearch) {
				provider = await getGroundedSearchProvider(model.webSearch);
			} else {
				throw new Error(`Model ${model.provider}/${model.id} does not support web search`);
			}
			if (!keylessAllowed && (await provider.isKeyless(authStorage, model))) {
				keylessSkipped = true;
				continue;
			}
			lastProvider = provider;
			// An extension may own the request for its provider's grounded models: it can search wherever that provider
			// has a credential, whatever api the grounding backend itself serves. Standalone engines (`web/*`) keep their
			// own backend checks.
			const extensionSearch = modelRegistry.getProviderWebSearch(model.provider);
			const available =
				extensionSearch && modelKind(model) !== "search"
					? authStorage.keys.source(model.provider) !== undefined
					: candidate.explicit
						? await provider.isExplicitlyAvailable(authStorage, model)
						: await provider.isAvailable(authStorage, model);
			if (!available && !candidate.explicit) continue;
			if (!available && candidate.explicit) {
				throw new SearchProviderError(
					provider.id,
					`${provider.label} web search is unavailable. Configure its credentials or select the automatic provider chain.`,
				);
			}
			availableProviderCount++;
			lastProvider = provider;

			const sentAt = Date.now();
			const searchParams: SearchParams = {
				query: params.query,
				parsedQuery,
				limit: params.limit,
				recency: params.recency,
				objective: params.objective,
				systemPrompt: webSearchSystemPrompt,
				maxOutputTokens: params.max_tokens,
				numSearchResults: params.num_search_results,
				temperature: params.temperature,
				signal,
				timeoutMs,
				authStorage,
				model,
				thinkingLevel: candidate.thinkingLevel,
				modelRegistry,
				explicit: candidate.explicit,
				keylessAllowed,
				sessionId,
			};
			const response = await (extensionSearch ? extensionSearch(searchParams) : provider.search(searchParams));
			// Before any rejection below: a response a later check discards was still billed.
			const billed = searchUsageMessage(model, response, Date.now() - sentAt);
			if (billed) journal?.(billed);

			// A host that silently drops the hosted search tool still answers from the
			// model's weights; without sources that answer is not a search result.
			if (modelKind(model) !== "search" && response.sources.length === 0 && !response.citations?.length) {
				throw new SearchProviderError(
					provider.id,
					`${provider.label} returned no sources; ${model.provider}/${model.id} may not support hosted web search.`,
					204,
				);
			}

			// Constraint pass over whatever the provider returned: enforce the
			// directives the provider could not (or only partially) honor natively.
			// Scope directives (site:/inurl:/exclusions) hold even when nothing is
			// left, and also filter citations; intitle:/filetype:/date relax when they
			// would wipe out every result. Answer text cannot be filtered, so it is
			// flagged when sources it may draw on were removed.
			let finalResponse = response;
			const constraintNotes: string[] = [];
			if (parsedQuery.hasConstraints && (response.sources.length > 0 || response.citations?.length)) {
				const filtered = applyQueryConstraints(response.sources, parsedQuery);
				const citations = scope ? response.citations?.filter(scope.matches) : response.citations;
				if (filtered.sources.length !== response.sources.length || citations !== response.citations) {
					finalResponse = {
						...response,
						sources: filtered.sources,
						...(citations === undefined ? {} : { citations }),
					};
				}
				for (const label of filtered.dropped) {
					constraintNotes.push(`no results matched \`${label}\`; the constraint was relaxed`);
				}
				if (scope) {
					if (filtered.sources.length === 0 && !citations?.length) {
						const miss = {
							provider,
							error: new SearchProviderError(provider.id, `no results inside \`${scope.label}\``, 204),
						};
						failures.push(miss);
						scopeMisses.push(miss);
						continue;
					}
					const offScope =
						response.sources.filter(source => !scope.matches(source)).length +
						(response.citations?.length ?? 0) -
						(citations?.length ?? 0);
					if (response.answer?.trim() && offScope > 0) {
						constraintNotes.push(
							`removed ${formatCount("source", offScope)} outside \`${scope.label}\`; the answer text is unfiltered and may draw on them`,
						);
					}
				}
			}
			if (modelKind(model) !== "search" && finalResponse.answer?.trim()) {
				constraintNotes.unshift(
					`synthesized answer by ${model.provider}/${model.id} hosted search, not a result list; check claims against the cited sources`,
				);
			}
			if (rerankSources && finalResponse.sources.length > 1 && !isNativelyRankedSearchProvider(provider.id)) {
				const evidence: EvidenceItem[] = finalResponse.sources.map(source => ({
					id: evidenceDigestId("web", [finalResponse.provider, source.url, source.snippet]),
					sourceKind: "web",
					sourceId: source.url,
					lineRange: source.snippet
						? { kind: "snippet", start: 0, end: Buffer.byteLength(source.snippet) }
						: undefined,
					timestamp: source.publishedDate,
					text: [source.title, source.snippet].filter(Boolean).join("\n"),
				}));
				const ranked = await rerankEvidence(
					evidence,
					params.query,
					retrievalDecisionEntry(decisionSettings, sessionId ?? _toolCallId, { signal, modelRegistry }),
				);
				const byId = new Map(
					evidence.map((item, index) => [item.id, { source: finalResponse.sources[index], text: item.text }]),
				);
				const sources = ranked
					.map(item => {
						const original = byId.get(item.id);
						if (!original) return undefined;
						const marked = item.text.startsWith("[contradicts] ") && !original.text.startsWith("[contradicts] ");
						return marked
							? {
									...original.source,
									snippet: `[contradicts] ${original.source.snippet ?? original.source.title}`,
								}
							: original.source;
					})
					.filter((source): source is (typeof finalResponse.sources)[number] => source !== undefined);
				finalResponse = { ...finalResponse, sources };
			}

			if (!hasRenderableSearchContent(finalResponse)) {
				throw new SearchProviderError(provider.id, `${provider.label} returned no renderable search content.`, 204);
			}

			const failed = failureDetails(failures);
			return {
				kind: "answer",
				response: finalResponse,
				notes: [...fallbackNotes(failed, provider), ...constraintNotes],
				failures: failed,
			};
		} catch (error) {
			// Surface user-initiated cancellation immediately so the session sees
			// a clean abort instead of a generic "all providers failed" message.
			// Without this, an AbortError from `fetch()` is treated as a provider
			// failure and the loop falls through to the next provider (or to the
			// summary error), masking the cancellation.
			throwIfAborted(signal);
			failedResponseProvider = provider?.id ?? "none";
			failures.push({ provider: provider ?? candidateMeta, error });
			if (error instanceof SearchProviderError && error.status === 429) {
				rateLimitedUntil.set(engineKey, Date.now() + RATE_LIMIT_COOLDOWN_MS);
			}
		}
	}

	if (scope && scopeMisses.length > 0) {
		// Engines answered, just not inside the requested scope: an empty result, not an error.
		const searched = scopeMisses.map(miss => miss.provider.label).join(", ");
		const failed = failureDetails(failures.filter(failure => !scopeMisses.some(miss => miss === failure)));
		const text = [
			...fallbackNotes(failed, { label: searched }).map(note => `Note: ${note}`),
			`No results from ${searched} matched \`${scope.label}\`.`,
		].join("\n");
		const response: SearchResponse = { provider: scopeMisses[0]!.provider.id, sources: [] };
		return {
			kind: "miss",
			text,
			details: failed.length > 0 ? { response, failures: failed } : { response },
		};
	}

	if (availableProviderCount === 0 && failures.length === 0) {
		const message = cfgOffline.get(activeSettings)
			? "No web search backend is available on the active model's provider under --offline."
			: selector
				? `No web search model matches selector "${selector}".`
				: keylessSkipped
					? "No configured web search service is available, and providers.webKeyless is off. Configure a search credential or turn providers.webKeyless on."
					: "No web search model configured.";
		return {
			kind: "miss",
			text: `Error: ${message}`,
			details: { response: { provider: "none", sources: [] }, error: message },
		};
	}

	const lastFailure = failures[failures.length - 1];
	const baseMessage = lastFailure
		? formatSearchProviderFailure(lastFailure.error, lastFailure.provider)
		: `Unknown error from ${lastProvider?.label ?? "web search provider"}`;
	const message =
		failures.length > 1 ? `All web search providers failed: ${formatSearchProviderFailures(failures)}` : baseMessage;

	return {
		kind: "miss",
		text: `Error: ${message}`,
		details: {
			response: { provider: failedResponseProvider, sources: [] },
			error: message,
			failures: failureDetails(failures),
		},
	};
}

function chainResult(outcome: ChainOutcome): SearchToolResult {
	if (outcome.kind === "miss") return { content: [{ type: "text", text: outcome.text }], details: outcome.details };
	const { response, notes, failures } = outcome;
	return {
		content: [{ type: "text", text: formatForLLM(response, notes) }],
		details: failures.length > 0 ? { response, failures } : { response },
	};
}

/** Execute web search: one provider selection walks the chain; an array of two or more distinct providers fans out. */
async function executeSearch(
	toolCallId: string,
	params: Omit<SearchQueryParams, "model">,
	options: ExecuteSearchOptions,
): Promise<SearchToolResult> {
	const { provider, ...rest } = params;
	if (!Array.isArray(provider))
		return chainResult(await searchChain(toolCallId, { ...rest, provider }, options, true));
	const providers = [...new Set(provider)];
	if (providers.length === 1) {
		return chainResult(await searchChain(toolCallId, { ...rest, provider: providers[0] }, options, true));
	}
	return executeFanout(toolCallId, rest, providers, options);
}

/** Slack past the per-provider transport timeout, so a provider's own timeout error reports before the branch deadline. */
const FANOUT_BRANCH_GRACE_MS = 1_000;

/**
 * One fan-out branch: an explicit single-provider walk under its own deadline, the per-provider transport timeout
 * plus a grace, raced so a provider that ignores its abort signal still cannot hold the call. Any failure except
 * the caller's cancellation comes back as a miss, so one provider never sinks the others.
 */
async function fanoutBranch(
	toolCallId: string,
	params: ChainSearchParams & { provider: AnySearchProviderId },
	options: ExecuteSearchOptions,
	timeoutMs: number,
): Promise<ChainOutcome> {
	const deadline = AbortSignal.timeout(timeoutMs + FANOUT_BRANCH_GRACE_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	const expired = Promise.withResolvers<never>();
	const onAbort = () => expired.reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	try {
		return await Promise.race([searchChain(toolCallId, params, { ...options, signal }, false), expired.promise]);
	} catch (error) {
		throwIfAborted(options.signal);
		const message = deadline.aborted
			? `timed out after ${timeoutMs / 1_000}s`
			: error instanceof Error
				? error.message
				: String(error);
		return {
			kind: "miss",
			text: `Error: ${message}`,
			details: { response: { provider: params.provider, sources: [] }, error: message },
		};
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

interface FanoutAnswer {
	id: AnySearchProviderId;
	label: string;
	response: SearchResponse;
}

/** Union of the answering providers' responses: sources merged by consensus, citations deduplicated by URL, answers attributed. */
function mergeFanoutResponses(answered: readonly FanoutAnswer[]): SearchResponse {
	const answers: string[] = [];
	const citations = new Map<string, SearchCitation>();
	const searchQueries = new Set<string>();
	const relatedQuestions = new Set<string>();
	for (const { label, response } of answered) {
		const answer = response.answer?.trim();
		if (answer) answers.push(`### ${label}\n${answer}`);
		for (const citation of response.citations ?? []) {
			const key = dedupKey(citation.url);
			if (!citations.has(key)) citations.set(key, citation);
		}
		for (const query of response.searchQueries ?? []) searchQueries.add(query);
		for (const question of response.relatedQuestions ?? []) relatedQuestions.add(question);
	}
	return {
		provider: answered[0]!.id,
		sources: mergeRankedSources(answered.map(entry => entry.response.sources)),
		...(answers.length > 0 ? { answer: answers.join("\n\n") } : {}),
		...(citations.size > 0 ? { citations: [...citations.values()] } : {}),
		...(searchQueries.size > 0 ? { searchQueries: [...searchQueries] } : {}),
		...(relatedQuestions.size > 0 ? { relatedQuestions: [...relatedQuestions] } : {}),
	};
}

/**
 * Query every provider in parallel, each as an explicit single-provider search under its own deadline, and merge
 * what answered: sources deduplicated by canonical URL and ordered by cross-provider consensus, then, with two or
 * more providers contributing sources and reranking on, by relevance: a cross-encoder (Jina on the gateway, the
 * rerank role or a Voyage rerank model), else the judge through the rank endpoint. A failed provider becomes a note;
 * the call fails only when every provider does. A ranking failure keeps the merge order and says so.
 */
async function executeFanout(
	toolCallId: string,
	params: Omit<SearchQueryParams, "provider" | "model">,
	providers: readonly AnySearchProviderId[],
	options: ExecuteSearchOptions,
): Promise<SearchToolResult> {
	const activeSettings = options.settings ?? settings;
	const modelRegistry =
		options.modelRegistry ?? new ModelRegistry(options.authStorage, undefined, { settings: activeSettings });
	const engines = gatewaySearchEnginesOf(cfgProvidersGatewaySearch.get(activeSettings));
	const label = (id: AnySearchProviderId) =>
		engines.find(engine => engine.id === id)?.label ?? getSearchProviderLabel(id);
	const timeoutMs = searchTimeoutMs(activeSettings);
	const branchOptions = { ...options, modelRegistry };
	const outcomes = await Promise.all(
		providers.map(provider => fanoutBranch(toolCallId, { ...params, provider }, branchOptions, timeoutMs)),
	);

	const answered: FanoutAnswer[] = [];
	const failures: SearchFailureDetail[] = [];
	const providerNotes: string[] = [];
	for (const [index, outcome] of outcomes.entries()) {
		const id = providers[index]!;
		if (outcome.kind === "answer") {
			answered.push({ id, label: label(id), response: outcome.response });
			for (const note of outcome.notes) providerNotes.push(`${label(id)}: ${note}`);
			continue;
		}
		const reported = outcome.details.failures;
		if (reported && reported.length > 0) {
			failures.push(...reported);
			continue;
		}
		const reason = (outcome.details.error ?? outcome.text).replace(/\s+/g, " ").trim();
		failures.push({ provider: id, label: label(id), reason: truncate(reason, MAX_FALLBACK_REASON_CHARS) });
	}

	if (answered.length === 0) {
		const message = `All requested web search providers failed: ${failures.map(failure => `${failure.provider}: ${failure.reason}`).join("; ")}`;
		return {
			content: [{ type: "text", text: `Error: ${message}` }],
			details: { response: { provider: providers[0]!, sources: [] }, error: message, failures },
		};
	}

	const merged = mergeFanoutResponses(answered);
	let sources = merged.sources;
	let order: SearchFanoutDetail["order"] = "merge";
	let judge: string | undefined;
	let rerankError: string | undefined;
	let reranker = false;
	const contributing = answered.filter(entry => entry.response.sources.length > 0).length;
	const rerank = params.rerank ?? cfgProvidersSearchRerankEnabled.get(activeSettings);
	if (rerank && contributing >= 2 && sources.length >= 2) {
		const ranked = await rerankSearchSources(params.query, sources, {
			settings: activeSettings,
			modelRegistry,
			sessionId: options.sessionId ?? toolCallId,
			usageLedger: options.usageLedger,
			recency: params.recency,
			signal: options.signal,
		});
		if (ranked.ok) {
			sources = ranked.sources;
			order = "judge";
			judge = ranked.model || undefined;
			reranker = ranked.stage === "cross-encoder";
		} else {
			rerankError = ranked.reason;
		}
	}
	// `limit` and `num_search_results` bound each provider's request; the merged list honors the same count.
	const cap = params.num_search_results ?? params.limit;
	if (cap !== undefined && Number.isFinite(cap) && cap >= 1) sources = sources.slice(0, Math.floor(cap));

	let summary = `merged ${formatCount("result", sources.length)} from ${formatCount("provider", answered.length)} (${answered.map(entry => entry.label).join(", ")})`;
	if (order === "judge") summary += judge && reranker ? `, reranked by ${judge}` : ", judge-ranked";
	else if (rerankError) summary += `; rerank unavailable (${rerankError}), merge order kept`;
	const notes = [summary, ...failures.map(failure => `${failure.label} failed: ${failure.reason}`), ...providerNotes];
	const response: SearchResponse = { ...merged, sources };
	const fanout: SearchFanoutDetail = {
		providers: answered.map(entry => entry.id),
		order,
		...(judge ? { judge } : {}),
		...(rerankError ? { rerankError } : {}),
	};
	return {
		content: [{ type: "text", text: formatForLLM(response, notes) }],
		details: failures.length > 0 ? { response, failures, fanout } : { response, fanout },
	};
}

export interface RunSearchQueryOptions {
	authStorage?: AuthStorage;
	modelRegistry?: ModelRegistry;
	sessionId?: string;
	sessionModel?: Model<Api>;
	settings?: Settings;
	signal?: AbortSignal;
}

/**
 * Execute a web search query for CLI/testing workflows.
 *
 * `authStorage` may be omitted; in that case we discover one via the standard
 * factory (`discoverAuthStorage`), which honours `OMP_AUTH_BROKER_URL` and
 * otherwise opens the local SQLite credential store.
 */
export async function runSearchQuery(
	params: SearchQueryParams,
	options: RunSearchQueryOptions = {},
): Promise<{ content: Array<{ type: "text"; text: string }>; details: SearchResultDetails }> {
	const createdAuthStorage = options.authStorage || options.modelRegistry ? undefined : await discoverAuthStorage();
	const authStorage = options.authStorage ?? options.modelRegistry?.authStorage ?? createdAuthStorage;
	if (!authStorage) {
		throw new Error("Failed to initialize authentication storage");
	}
	try {
		const { model, ...toolParams } = params;
		return await executeSearch("cli-web-search", toolParams, {
			authStorage,
			model,
			modelRegistry: options.modelRegistry,
			sessionId: options.sessionId,
			decisionSettings: settings,
			sessionModel: options.sessionModel,
			settings: options.settings,
			signal: options.signal,
		});
	} finally {
		createdAuthStorage?.close();
	}
}

/** Description without the X operators, for hosts without a model registry. */
const plainDescription = prompt.render(webSearchDescription);

/**
 * Description rendered on first read with a model registry, then reused for
 * the process: re-checking xAI auth per read would rewrite the tool
 * description, and invalidate the prompt cache, whenever auth changes.
 */
let registryDescription: string | undefined;

/** Approval prompt rows for a search: the query it would send to a provider. */
function formatSearchApprovalDetails(args: unknown): string[] {
	const query = (args as Partial<SearchToolParams> | null | undefined)?.query;
	return [`Query: ${typeof query === "string" ? truncateForPrompt(query) : "(missing)"}`];
}

/**
 * Web search tool implementation.
 *
 * Supports the configured web model role chain with automatic fallback.
 */
export class WebSearchTool implements AgentTool<typeof webSearchSchema, SearchResultDetails>, FileTouchingTool {
	readonly name = "web_search";
	readonly approval = "read" as const;
	readonly formatApprovalDetails = formatSearchApprovalDetails;
	/** Touches no file: later edits need not wait for the search. */
	touchedFiles(): readonly string[] {
		return [];
	}
	readonly label = "Web Search";
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search the web for up-to-date information";

	#session: ToolSession;
	#parameters: typeof webSearchSchema | undefined;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	/**
	 * The schema with this session's configured gateway engines in the
	 * `provider` enum. Fixed at first read, like the description, so a settings
	 * change never rewrites the provider-visible tool mid-session.
	 */
	get parameters(): typeof webSearchSchema {
		this.#parameters ??= buildWebSearchSchema(
			gatewaySearchEnginesOf(cfgProvidersGatewaySearch.get(this.#session.settings)),
		);
		return this.#parameters;
	}

	/** Advertises X search operators when an X-capable engine was reachable at the process's first read. */
	get description(): string {
		const modelRegistry = this.#session.modelRegistry;
		if (!modelRegistry) return plainDescription;
		registryDescription ??= prompt.render(webSearchDescription, { xSearch: xSearchReachable(modelRegistry) });
		return registryDescription;
	}

	async execute(
		_toolCallId: string,
		params: SearchToolParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchResultDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SearchResultDetails>> {
		const authStorage = this.#session.authStorage ?? (await discoverAuthStorage());
		const sessionId = this.#session.getSessionId?.() ?? undefined;
		return executeSearch(_toolCallId, params, {
			authStorage,
			modelRegistry: this.#session.modelRegistry,
			sessionId,
			decisionSettings: this.#session.settings,
			sessionModel: this.#session.getActiveModel?.(),
			settings: this.#session.settings,
			signal,
			usageLedger: this.#session.sessionManager,
		});
	}
}

/** Web search tool as CustomTool for consumers embedding the custom-tool API. */
export const webSearchCustomTool: CustomTool<typeof webSearchSchema, SearchResultDetails> = {
	name: "web_search",
	label: "Web Search",
	description: plainDescription,
	parameters: webSearchSchema,

	approval: "read",
	formatApprovalDetails: formatSearchApprovalDetails,
	async execute(
		toolCallId: string,
		params: SearchToolParams,
		_onUpdate,
		ctx: CustomToolContext,
		signal?: AbortSignal,
	) {
		const authStorage = ctx.modelRegistry?.authStorage ?? (await discoverAuthStorage());
		const sessionId = ctx.sessionManager.getSessionId();
		return executeSearch(toolCallId, params, {
			authStorage,
			modelRegistry: ctx.modelRegistry,
			sessionId,
			decisionSettings: ctx.settings ?? settings,
			sessionModel: ctx.model,
			signal,
		});
	},
};

export function getSearchTools(): CustomTool<typeof webSearchSchema, SearchResultDetails>[] {
	return [webSearchCustomTool];
}

export { getSearchProvider } from "./provider";
export type { SearchProviderId as SearchProvider, SearchResponse } from "./types";
