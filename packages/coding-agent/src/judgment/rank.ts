/**
 * Private generic ranking adapter: one judge `noul` per caller item under a server-side purpose template, answered
 * through the judge role chain. Callers name a purpose and supply items; they never supply judge instructions.
 */
import { type JudgmentState, judgmentModelMatches, NativeJudgeResponseError, type NoulQuestion } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { json } from "@oh-my-pi/pi-ai/auth-gateway/http";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { redactDecisionPayload } from "../decision/redact";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "./index";
import {
	allowed,
	authenticate,
	boundedBody,
	type DiscoveryRankOptions,
	identityText,
	invalidRankingResponse,
	type JudgeLimits,
	judgeLimits,
	probability,
	rankingRoute,
	watchJudgmentPolicy,
} from "./tool-discovery";

export const JUDGMENT_RANK_LIMITS = Object.freeze({
	items: 4096,
	itemIdChars: 64,
	// Mirrors the Bifrost spotlight item cap: 32,768 prompt tokens at ~4 characters a token.
	itemChars: 131_072,
	queryChars: 8192,
	contextChars: 4096,
	bodyBytes: 4 * 1024 * 1024,
	defaultBudgetMs: 5000,
	minBudgetMs: 1000,
	maxBudgetMs: 30_000,
	/** Kept back from the caller's budget so the answer reaches it before its own deadline. */
	safetyMarginMs: 250,
	/** Judge requests one ranking keeps in flight. */
	chunksInFlight: 8,
	concurrency: 8,
	requestsPerMinute: 600,
});
/** Share of a judge's state-token budget the items of one request may fill; the rest carries the query and context. */
const ITEM_STATE_SHARE = 0.5;
/** State tokens an item adds beyond its text: its key, the JSON framing and its question. */
const ITEM_OVERHEAD_TOKENS = 16;

/** Spotlight's measured line-relevance rubric, applied to every line. */
const SPOTLIGHT_CRITERIA = Object.freeze({
	true: "The agent needs this line from the output for its current call (intent): it states, decides, or locates what the intent asks for.",
	false: "Routine line the agent can do without for this call.",
});

/**
 * Web-search relevance rubric for merged multi-engine results: rewards pages that answer the query itself, not pages
 * that merely share its words, since keyword overlap is what every engine already ranked by.
 */
const SEARCH_RESULTS_CRITERIA = Object.freeze({
	true: "The result directly answers or substantively serves the query (task): an on-topic, specific, credible page (primary source, official documentation, or a focused authoritative treatment) the searcher would open first, current enough when the query asks for recent information (recency).",
	false: "Off-topic, tangential, thin, outdated for the query, a generic landing or listing page, SEO spam, or a page that only shares the query's keywords.",
});

/** The server-side judge template of a ranking purpose. */
interface RankPurpose {
	/** Context keys a request may carry, in judge-state order; any other key refuses the request. */
	readonly context: Readonly<Record<string, true>>;
	/** Leading letter of the chunk-local question keys (`l00`, `r00`, …). */
	readonly keyPrefix: string;
	/** The judge question for the item keyed `key` within its chunk. */
	question(key: string): string;
	/** The judge state of one chunk; `context` holds only the keys the request carried, `items` maps each chunk-local question key to its item text. */
	state(query: string, context: Readonly<Record<string, string>>, items: Record<string, string>): JudgmentState;
}

const PURPOSES: Readonly<Record<string, RankPurpose>> = Object.freeze({
	"spotlight-lines": {
		context: { commands: true, said: true, intent: true, source: true, probe: true },
		keyPrefix: "l",
		question: key => `Line ${key}: does the agent need it now?`,
		state: (query, context, items) => ({ task: query, ...context, criteria: SPOTLIGHT_CRITERIA, lines: items }),
	},
	"search-results": {
		context: { recency: true },
		keyPrefix: "r",
		question: key => `Result ${key}: how relevant and useful is it for the query?`,
		state: (query, context, items) => ({
			task: query,
			...context,
			criteria: SEARCH_RESULTS_CRITERIA,
			results: items,
		}),
	},
});

interface RankItem {
	id: string;
	text: string;
}
interface RankInput {
	purpose: string;
	query: string;
	context: Record<string, string>;
	items: RankItem[];
	budgetMs: number;
}

function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
/** Whether `value` is a string of at most `max` Unicode characters. */
function bounded(value: unknown, max: number): value is string {
	if (typeof value !== "string") return false;
	// UTF-16 code units never undercount characters.
	if (value.length <= max) return true;
	let count = 0;
	for (const _ of value) if (++count > max) return false;
	return true;
}
function itemId(value: unknown): value is string {
	return (
		bounded(value, JUDGMENT_RANK_LIMITS.itemIdChars) &&
		value.length > 0 &&
		value.isWellFormed() &&
		!/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
	);
}
function parseInput(value: unknown): RankInput | undefined {
	if (
		!object(value) ||
		value.version !== 1 ||
		typeof value.purpose !== "string" ||
		!Object.hasOwn(PURPOSES, value.purpose) ||
		!bounded(value.query, JUDGMENT_RANK_LIMITS.queryChars) ||
		!Array.isArray(value.items) ||
		value.items.length < 1 ||
		value.items.length > JUDGMENT_RANK_LIMITS.items
	)
		return undefined;
	const purpose = PURPOSES[value.purpose];
	const context: Record<string, string> = {};
	if (value.context !== undefined) {
		if (!object(value.context)) return undefined;
		const fields = value.context;
		if (Object.keys(fields).some(key => !Object.hasOwn(purpose.context, key))) return undefined;
		// Canonical key order keeps the judge state, and so its cached answers, independent of the caller's order.
		for (const key in purpose.context) {
			const field = fields[key];
			if (field === undefined) continue;
			if (!bounded(field, JUDGMENT_RANK_LIMITS.contextChars)) return undefined;
			context[key] = field;
		}
	}
	let budgetMs: number = JUDGMENT_RANK_LIMITS.defaultBudgetMs;
	if (value.budgetMs !== undefined) {
		if (typeof value.budgetMs !== "number" || !Number.isFinite(value.budgetMs)) return undefined;
		budgetMs = Math.min(
			JUDGMENT_RANK_LIMITS.maxBudgetMs,
			Math.max(JUDGMENT_RANK_LIMITS.minBudgetMs, Math.round(value.budgetMs)),
		);
	}
	const items: RankItem[] = [];
	const ids = new Set<string>();
	for (const item of value.items) {
		if (!object(item) || !itemId(item.id) || ids.has(item.id) || !bounded(item.text, JUDGMENT_RANK_LIMITS.itemChars))
			return undefined;
		ids.add(item.id);
		items.push({ id: item.id, text: item.text });
	}
	return { purpose: value.purpose, query: value.query, context, items, budgetMs };
}

/**
 * Splits items, in order, into the judge requests `limits` admits: at most `judgment-questions-max` and
 * `judgment-batch-sharp` items each, and no more item state tokens than half of `judgment-state-tokens`. An item
 * larger than that alone still gets its own request. Returns `[start, end)` index ranges.
 */
function planChunks(tokens: readonly number[], limits: JudgeLimits): [number, number][] {
	const maxItems = Math.max(1, Math.min(limits.questionsMax, limits.sharpBatch));
	const budget = Math.floor(limits.stateTokens * ITEM_STATE_SHARE);
	const chunks: [number, number][] = [];
	let start = 0;
	let used = 0;
	for (let index = 0; index < tokens.length; index++) {
		if (index > start && (index - start >= maxItems || used + tokens[index] > budget)) {
			chunks.push([start, index]);
			start = index;
			used = 0;
		}
		used += tokens[index];
	}
	chunks.push([start, tokens.length]);
	return chunks;
}
/** The question key of the item at `offset` within its chunk under the purpose's prefix, as Spotlight keyed lines (`l00`, `l01`, …). */
function itemKey(prefix: string, offset: number): string {
	return `${prefix}${String(offset).padStart(2, "0")}`;
}

/**
 * `POST /internal/judgment/rank`: scores every item of a request for its purpose through the judge role chain,
 * under the rank-only token. Items are split per judge candidate into the requests that judge answers sharply and
 * judged at most {@link JUDGMENT_RANK_LIMITS.chunksInFlight} at a time; any invalid chunk answer moves the whole
 * ranking to the next candidate, so a response scores every item from one judge or fails.
 */
export function createJudgmentRankHandler(options: DiscoveryRankOptions): (request: Request) => Promise<Response> {
	let active = 0;
	let windowStart = 0;
	let windowRequests = 0;
	return async req => {
		const start = performance.now();
		// Admission is bounded by the longest budget; the request's own budget takes over once it is read.
		let signal = AbortSignal.any([req.signal, AbortSignal.timeout(JUDGMENT_RANK_LIMITS.maxBudgetMs)]);
		let admitted = false;
		try {
			const refused = await authenticate(req, options.loadToken, signal);
			if (refused) return refused;
			if (
				req.method !== "POST" ||
				req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
			)
				return json(400, { error: "expected JSON POST" });
			if (active >= JUDGMENT_RANK_LIMITS.concurrency) return json(429, { error: "ranking busy" });
			active++;
			admitted = true;
			let input: RankInput | undefined;
			try {
				input = parseInput(await boundedBody(req, signal, JUDGMENT_RANK_LIMITS.bodyBytes));
			} catch {
				return json(signal.aborted ? 408 : 400, { error: "invalid ranking request" });
			}
			if (!input) return json(400, { error: "invalid ranking request" });
			// The budget runs from arrival: what admission spent is already gone.
			const remainingMs = Math.floor(
				input.budgetMs - JUDGMENT_RANK_LIMITS.safetyMarginMs - (performance.now() - start),
			);
			if (remainingMs <= 0) return json(504, { error: "ranking unavailable" });
			signal = AbortSignal.any([req.signal, AbortSignal.timeout(remainingMs)]);
			const settings = await untilAborted(signal, options.loadSettings);
			if (!allowed(settings)) return json(403, { error: "ranking blocked by judgment policy" });
			const now = Date.now();
			if (now - windowStart >= 60_000) {
				windowStart = now;
				windowRequests = 0;
			}
			if (windowRequests >= JUDGMENT_RANK_LIMITS.requestsPerMinute)
				return json(429, { error: "ranking rate limit" });
			const purpose = PURPOSES[input.purpose];
			const redacted = redactDecisionPayload({
				query: input.query,
				context: input.context,
				items: input.items.map(item => item.text),
			}).value;
			const tokens = redacted.items.map(text => Math.ceil(text.length / 4) + ITEM_OVERHEAD_TOKENS);
			const items = input.items;
			const policy = watchJudgmentPolicy(settings, signal, options.loadSettings);
			try {
				windowRequests++;
				const ranking = await resolveJudge({
					settings,
					registry: options.registry,
					inferenceSession: options.inferenceSession?.(),
					purpose: `judgment-rank:${input.purpose}`,
					onUsage: journalJudgmentUsage(options.usageLedger),
					telemetry: options.telemetry,
					costGate: options.costGate,
					cache: options.cache ?? sharedJudgmentCache(),
				}).withSystemOneCandidate(
					async (candidate, _kind, model) => {
						await policy.check();
						const route = rankingRoute(model);
						const chunks = planChunks(tokens, judgeLimits(model));
						const failed = new AbortController();
						const chunkSignal = AbortSignal.any([policy.signal, failed.signal]);
						let failure: unknown;
						const scores: number[] = [];
						// Every chunk names a producer verified against the route; the first one's is reported.
						let answeredModel = "";
						let inputTokens = 0;
						let outputTokens = 0;
						let costUsd = 0;
						let next = 0;
						const judgeChunk = async (index: number): Promise<void> => {
							const [from, to] = chunks[index];
							const lines: Record<string, string> = {};
							const questions: Record<string, NoulQuestion> = {};
							for (let item = from; item < to; item++) {
								const key = itemKey(purpose.keyPrefix, item - from);
								lines[key] = redacted.items[item];
								questions[key] = { type: "noul", instructions: purpose.question(key) };
							}
							const result = await candidate.judge(
								{ state: purpose.state(redacted.query, redacted.context, lines), questions },
								{ signal: chunkSignal },
							);
							chunkSignal.throwIfAborted();
							if (!identityText(result.model) || !judgmentModelMatches(route.expectedResponseModel, result))
								throw new NativeJudgeResponseError("model-mismatch", model.provider);
							if (result.confidenceKind !== "distribution" || Object.keys(result.answers).length !== to - from)
								throw invalidRankingResponse(model.provider);
							for (let item = from; item < to; item++) {
								const noul = result.answers[itemKey(purpose.keyPrefix, item - from)]?.noul;
								if (!probability(noul)) throw invalidRankingResponse(model.provider);
								scores[item] = noul;
							}
							if (index === 0) answeredModel = result.model;
							inputTokens += result.usage.input;
							outputTokens += result.usage.output;
							costUsd += result.usage.cost.total;
						};
						// The first failing chunk stops dispatch and aborts its in-flight siblings: the candidate failed.
						const drain = async (): Promise<void> => {
							while (next < chunks.length && !chunkSignal.aborted) {
								try {
									await judgeChunk(next++);
								} catch (error) {
									if (!failed.signal.aborted) {
										failure = error;
										failed.abort(error);
									}
								}
							}
						};
						await Promise.all(
							Array.from({ length: Math.min(JUDGMENT_RANK_LIMITS.chunksInFlight, chunks.length) }, drain),
						);
						if (failed.signal.aborted) throw failure;
						policy.signal.throwIfAborted();
						return {
							...route,
							scores,
							model: answeredModel,
							provider: model.provider,
							api: model.api,
							chunks: chunks.length,
							usage: { inputTokens, outputTokens, estimatedCostUsd: costUsd },
						};
					},
					{
						signal: policy.signal,
						fetch: options.fetch,
						requireResponseModel: true,
						maxAttempts: 1,
					},
				);
				await policy.check();
				const durationMs = Math.round(performance.now() - start);
				logger.debug("Judgment ranking completed", {
					purpose: input.purpose,
					model: ranking.model,
					items: items.length,
					chunks: ranking.chunks,
					durationMs,
					estimatedCostUsd: ranking.usage.estimatedCostUsd,
				});
				return json(
					200,
					{
						version: 1,
						scores: Object.fromEntries(items.map((item, index) => [item.id, ranking.scores[index]])),
						model: ranking.model,
						route: ranking.route,
						provider: ranking.provider,
						api: ranking.api,
						requestedModel: ranking.requestedModel,
						expectedResponseModel: ranking.expectedResponseModel,
						confidenceKind: "distribution",
						usage: ranking.usage,
						durationMs,
					},
					{ "Cache-Control": "no-store" },
				);
			} catch (error) {
				if (policy.signal.aborted && !signal.aborted) return json(409, { error: "judgment policy changed" });
				throw error;
			} finally {
				policy.dispose();
			}
		} catch (error) {
			if (!signal.aborted && error instanceof AIError.ProviderResponseError)
				return json(502, { error: "invalid ranking response" });
			return json(signal.aborted ? 504 : 503, { error: "ranking unavailable" });
		} finally {
			if (admitted) active--;
		}
	};
}
