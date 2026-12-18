/** Private discovery-only HTTP adapters. They never execute tools or expose provider credentials. */
import type { AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import {
	type FetchImpl,
	type InferenceSessionContext,
	isJudgmentApi,
	judgmentModelMatches,
	judgmentResponseModelId,
	NativeJudgeResponseError,
	type Model,
	type NoulQuestion,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isAuthorized, json } from "@oh-my-pi/pi-ai/auth-gateway/http";
import {
	resolveJudgmentBatchSharp,
	resolveJudgmentQuestionsMax,
	resolveJudgmentStateTokens,
} from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import { logger, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { redactDecisionPayload } from "../decision/redact";
import { readTrustedGlobalSetting, resolveJudgmentEnabled, resolvePrivacyMode } from "../decision/resolve";
import relevancePrompt from "../prompts/system/tool-discovery-relevance.md" with { type: "text" };
import sufficientPrompt from "../prompts/system/tool-discovery-sufficient.md" with { type: "text" };
import type { CostGateApi } from "../session/cost-gate";
import type { ModelUsageLedger } from "../session/model-usage-journal";
import { cfgRetryFallbackChains } from "../session/settings";
import { createJudgmentPolicyScope } from "./config";
import { type JudgmentCache, journalJudgmentUsage, resolveJudge, sharedJudgmentCache } from "./index";

export const TOOL_DISCOVERY_LIMITS = Object.freeze({
	candidates: 64,
	queryChars: 2048,
	bodyBytes: 64 * 4096 + 8192, // worst case: a full 64-candidate request at ~4 KiB per candidate plus query/overhead; advertised as maxBodyBytes so consumers size requests to fit
	// Total ranking window; Bifrost's code-mode discovery waits 6 s for the answer.
	// Each judge candidate gets `judgment.attemptTimeoutMs` of it while a configured
	// fallback remains, so a stalled primary still leaves time for the fallback chain.
	timeoutMs: 5600,
	concurrency: 2,
	requestsPerMinute: 60,
});
/**
 * What the primary judge leaves unassigned in the catalog. `questionsMax` applies only when no judge resolves (the
 * safest common cap); a resolved judge without `judgment-questions-max` takes any batch size, bounded in practice
 * by `unboundedQuestionsMax`.
 */
export const JUDGE_LIMIT_DEFAULTS = Object.freeze({
	questionsMax: 32,
	unboundedQuestionsMax: 1024,
	stateTokens: 65536,
	sharpBatch: 32,
});
/**
 * Conservative state tokens one candidate costs at the admission bounds: a full 1,024-character description plus
 * server, name and parameter names, at about four characters per token.
 */
const CANDIDATE_STATE_TOKENS = 320;
/** The longest candidate description {@link parseInput} admits. */
const MAX_DESCRIPTION_CHARS = 1024;
/** Limits a discovery consumer sizes its ranking requests to; see {@link discoveryLimits}. */
export interface DiscoveryLimits {
	/** Changes whenever the judge chain or any limit below changes; consumers re-read the limits on change. */
	revision: string;
	/** Most candidates one ranking judges in a single native request, the pool `sufficient` question included. */
	maxCandidates: number;
	/** The primary judge's `judgment-questions-max`, or {@link JUDGE_LIMIT_DEFAULTS} when unassigned. */
	maxQuestionsPerRequest: number;
	/** The primary judge's `judgment-state-tokens`, or {@link JUDGE_LIMIT_DEFAULTS} when unassigned. */
	maxStateTokens: number;
	maxDescriptionChars: number;
	recommendedTimeoutMs: number;
	/** Largest ranking request body admitted, sized for a full candidate set; consumers cap their request bytes below it. */
	maxBodyBytes: number;
	/** The primary judge's quality-optimal items per request (`judgment-batch-sharp`). */
	sharpBatch: number;
}
export interface DiscoveryRankOptions {
	registry: ModelRegistry;
	loadSettings: () => Promise<Settings>;
	loadToken: () => Promise<string | undefined>;
	fetch?: FetchImpl;
	/** Requester attribution when the host has an originating session. */
	inferenceSession?: () => InferenceSessionContext | Promise<InferenceSessionContext>;
	/** Journals every billed ranking attempt when the host has a session ledger. */
	usageLedger?: Partial<ModelUsageLedger>;
	/** Refuses ranking attempts at the host session tree's cost cap and adds their cost. */
	costGate?: CostGateApi;
	/** Emits one `judgment` span per ranking attempt. */
	telemetry?: AgentTelemetryConfig;
	/** Native answer cache; defaults to the process-wide {@link sharedJudgmentCache}. */
	cache?: JudgmentCache;
}
export type DiscoveryLimitsOptions = Pick<DiscoveryRankOptions, "registry" | "loadSettings" | "loadToken">;
interface DiscoveryCandidate {
	id: string;
	server: string;
	name: string;
	description: string;
	parameters: string[];
}
interface DiscoveryInput {
	version: 1;
	revision: string;
	query: string;
	candidates: DiscoveryCandidate[];
}
function object(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
function text(value: unknown, max: number, empty = false): value is string {
	return (
		typeof value === "string" &&
		(empty || value.trim().length > 0) &&
		Array.from(value).length <= max &&
		!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value)
	);
}
function parseInput(value: unknown): DiscoveryInput | undefined {
	if (
		!object(value) ||
		value.version !== 1 ||
		!text(value.query, TOOL_DISCOVERY_LIMITS.queryChars) ||
		!text(value.revision, 128) ||
		!Array.isArray(value.candidates) ||
		value.candidates.length < 1 ||
		value.candidates.length > TOOL_DISCOVERY_LIMITS.candidates
	)
		return undefined;
	const candidates: DiscoveryCandidate[] = [];
	const ids = new Set<string>();
	for (const item of value.candidates) {
		if (
			!object(item) ||
			!text(item.id, 256) ||
			!text(item.server, 128) ||
			!text(item.name, 128) ||
			!text(item.description, MAX_DESCRIPTION_CHARS, true) ||
			!Array.isArray(item.parameters) ||
			item.parameters.length > 32 ||
			!item.parameters.every(p => text(p, 128)) ||
			ids.has(item.id)
		)
			return undefined;
		ids.add(item.id);
		candidates.push({
			id: item.id,
			server: item.server,
			name: item.name,
			description: item.description,
			parameters: item.parameters as string[],
		});
	}
	return { version: 1, revision: value.revision, query: value.query.trim(), candidates };
}
/** Reads and parses a JSON request body of at most `maxBytes`, declared or streamed; throws on anything else. */
export async function boundedBody(
	req: Request,
	signal: AbortSignal,
	maxBytes: number = TOOL_DISCOVERY_LIMITS.bodyBytes,
): Promise<unknown> {
	const declared = req.headers.get("content-length");
	if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new Error("invalid body");
	if (!req.body) throw new Error("invalid body");
	const reader = req.body.getReader();
	const chunks: Uint8Array[] = [];
	let bytes = 0;
	try {
		while (true) {
			const part = await untilAborted(signal, () => reader.read());
			if (part.done) break;
			bytes += part.value.length;
			if (bytes > maxBytes) throw new Error("invalid body");
			chunks.push(part.value);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
export function policyIdentity(settings: Settings): string {
	return JSON.stringify({
		enabled: resolveJudgmentEnabled(settings),
		privacy: resolvePrivacyMode(settings),
		roles: settings.getModelRoles(),
		fallbacks: cfgRetryFallbackChains.get(settings).judge,
		disabled: cfgDisabledProviders.get(settings),
		globalDisabled: readTrustedGlobalSetting(settings, "disabledProviders"),
	});
}
export function allowed(settings: Settings): boolean {
	return resolveJudgmentEnabled(settings) && resolvePrivacyMode(settings) === "full-context";
}
export function probability(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}
export function identityText(value: unknown, max = 512): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.isWellFormed() &&
		value.trim() === value &&
		Buffer.byteLength(value, "utf8") <= max &&
		!/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value)
	);
}
/** Batch axes of a judge, read defensively: older catalogs assign neither the state-token nor the sharp-batch axis. */
export interface JudgeLimits {
	/** `judgment-questions-max`; {@link JUDGE_LIMIT_DEFAULTS.unboundedQuestionsMax} for an uncapped judge. */
	questionsMax: number;
	/** `judgment-state-tokens`. */
	stateTokens: number;
	/** `judgment-batch-sharp`. */
	sharpBatch: number;
}
/** The batch axes of judge `model`, or {@link JUDGE_LIMIT_DEFAULTS} when no judge resolves or an axis is unassigned. */
export function judgeLimits(model: Model | undefined): JudgeLimits {
	if (!model)
		return {
			questionsMax: JUDGE_LIMIT_DEFAULTS.questionsMax,
			stateTokens: JUDGE_LIMIT_DEFAULTS.stateTokens,
			sharpBatch: JUDGE_LIMIT_DEFAULTS.sharpBatch,
		};
	return {
		questionsMax: resolveJudgmentQuestionsMax(model) ?? JUDGE_LIMIT_DEFAULTS.unboundedQuestionsMax,
		stateTokens: resolveJudgmentStateTokens(model) ?? JUDGE_LIMIT_DEFAULTS.stateTokens,
		sharpBatch: resolveJudgmentBatchSharp(model) ?? JUDGE_LIMIT_DEFAULTS.sharpBatch,
	};
}
/**
 * Ranking limits for `primary`, the judge-role candidate a ranking routes to first. Sized for the primary alone: a
 * fallback with a lower question cap splits the request rather than re-planning it, since the consumer sizes its
 * candidates before the chain runs.
 *
 * `maxCandidates` leaves room for the pool `sufficient` question, so a ranking at the cap is one native request, and
 * keeps the candidates within half the state-token budget. It is advisory: an admitted larger request is still
 * judged in full, split as the judge requires, because consumers require every candidate ranked.
 */
export function discoveryLimits(primary: Model | undefined): Omit<DiscoveryLimits, "revision"> {
	const limits = judgeLimits(primary);
	return {
		maxCandidates: Math.max(
			1,
			Math.min(
				TOOL_DISCOVERY_LIMITS.candidates,
				limits.questionsMax - 1,
				Math.floor(limits.stateTokens / 2 / CANDIDATE_STATE_TOKENS),
			),
		),
		maxQuestionsPerRequest: limits.questionsMax,
		maxStateTokens: limits.stateTokens,
		maxDescriptionChars: MAX_DESCRIPTION_CHARS,
		// Static: the gateway keeps no per-purpose latency ledger (it has no session), and the ranking window must
		// cover a stalled primary plus its fallbacks, which a primary's own latency percentile would not.
		recommendedTimeoutMs: TOOL_DISCOVERY_LIMITS.timeoutMs,
		maxBodyBytes: TOOL_DISCOVERY_LIMITS.bodyBytes,
		sharpBatch: limits.sharpBatch,
	};
}
/** Authenticates a ranking request with the rank-only token; a response refuses it, `undefined` admits it. */
export async function authenticate(
	req: Request,
	loadToken: () => Promise<string | undefined>,
	signal: AbortSignal,
): Promise<Response | undefined> {
	const token = await untilAborted(signal, loadToken);
	if (!token || token.length < 32 || token.length > 4096) return json(404, { error: "ranking disabled" });
	if (!isAuthorized(req, new Set([token]))) return json(401, { error: "unauthorized" });
	return undefined;
}
/** A ranking's hold on the judgment policy it was admitted under; see {@link watchJudgmentPolicy}. */
export interface JudgmentPolicyWatch {
	/** Aborts with the request, on a policy-scope change, or once a reloaded policy no longer matches the admitted one. */
	readonly signal: AbortSignal;
	/** Reloads the policy now and throws once {@link signal} has aborted; concurrent calls share one reload. */
	check(): Promise<void>;
	dispose(): void;
}
/**
 * Holds a ranking to the policy it was admitted under: reloads it every 100 ms and on each
 * {@link JudgmentPolicyWatch.check}, aborting the ranking when enablement, privacy, the judge chain or the disabled
 * providers change, or when the reload itself fails.
 */
export function watchJudgmentPolicy(
	settings: Settings,
	signal: AbortSignal,
	loadSettings: () => Promise<Settings>,
): JudgmentPolicyWatch {
	const identity = policyIdentity(settings);
	const policy = new AbortController();
	const scope = createJudgmentPolicyScope(settings, AbortSignal.any([signal, policy.signal]));
	let pending: Promise<void> | undefined;
	const check = (): Promise<void> =>
		(pending ??= (async () => {
			try {
				scope.signal.throwIfAborted();
				const current = await untilAborted(scope.signal, loadSettings);
				if (identity !== policyIdentity(current))
					policy.abort(new DOMException("Judgment policy changed", "AbortError"));
			} catch (error) {
				policy.abort(error);
			}
			scope.signal.throwIfAborted();
		})().finally(() => {
			pending = undefined;
		}));
	const monitor = setInterval(() => {
		void check().catch(() => {});
	}, 100);
	monitor.unref();
	return {
		signal: scope.signal,
		check,
		dispose() {
			clearInterval(monitor);
			scope.dispose();
		},
	};
}
/** The identities a ranking reports for the judge route that answered it. */
export interface RankingRoute {
	/** `provider/id` of the judge-role candidate. */
	route: string;
	/** The selector sent on the wire. */
	requestedModel: string;
	/** The producer the response must name. */
	expectedResponseModel: string;
}
/** The identities of judge `model`; throws for a route whose identities are unsafe to report. */
export function rankingRoute(model: Model): RankingRoute {
	const route = `${model.provider}/${model.id}`;
	const requestedModel = model.requestModelId ?? model.id;
	const expectedResponseModel = judgmentResponseModelId(model);
	if (
		!isJudgmentApi(model.api) ||
		!identityText(model.provider) ||
		model.provider.includes("/") ||
		!identityText(model.id) ||
		!identityText(route, 1025) ||
		!identityText(requestedModel) ||
		!identityText(expectedResponseModel)
	)
		throw new AIError.ProviderResponseError("invalid ranking route", { provider: model.provider, kind: "envelope" });
	return { route, requestedModel, expectedResponseModel };
}
/** A judge answer that cannot be returned as a ranking: the chain advances past it. */
export function invalidRankingResponse(provider: string): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError("invalid ranking response", { provider, kind: "envelope" });
}
/** `GET /internal/judgment/limits`: the ranking limits of the current primary judge, under the rank-only token. */
export function createJudgmentLimitsHandler(options: DiscoveryLimitsOptions): (request: Request) => Promise<Response> {
	return async req => {
		const signal = AbortSignal.any([req.signal, AbortSignal.timeout(TOOL_DISCOVERY_LIMITS.timeoutMs)]);
		try {
			const refused = await authenticate(req, options.loadToken, signal);
			if (refused) return refused;
			if (req.method !== "GET") return json(405, { error: "expected GET" });
			const settings = await untilAborted(signal, options.loadSettings);
			if (!allowed(settings)) return json(403, { error: "ranking blocked by judgment policy" });
			const primary = resolveJudge({
				settings,
				registry: options.registry,
				purpose: "tool-discovery-rank",
			}).primaryModel();
			const limits = discoveryLimits(primary);
			const revision = new Bun.CryptoHasher("sha256")
				.update(
					JSON.stringify({
						policy: policyIdentity(settings),
						primary: primary && `${primary.provider}/${primary.id}`,
						limits,
					}),
				)
				.digest("hex");
			const body: DiscoveryLimits = { revision, ...limits };
			return json(200, body, { "Cache-Control": "no-store" });
		} catch {
			return json(signal.aborted ? 504 : 503, { error: "limits unavailable" });
		}
	};
}
export function createToolDiscoveryRankHandler(options: DiscoveryRankOptions): (request: Request) => Promise<Response> {
	let active = 0;
	let windowStart = 0;
	let windowRequests = 0;
	return async req => {
		const start = performance.now();
		const signal = AbortSignal.any([req.signal, AbortSignal.timeout(TOOL_DISCOVERY_LIMITS.timeoutMs)]);
		let admitted = false;
		try {
			const refused = await authenticate(req, options.loadToken, signal);
			if (refused) return refused;
			if (
				req.method !== "POST" ||
				req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json"
			)
				return json(400, { error: "expected JSON POST" });
			if (active >= TOOL_DISCOVERY_LIMITS.concurrency) return json(429, { error: "ranking busy" });
			active++;
			admitted = true;
			let input: DiscoveryInput | undefined;
			try {
				input = parseInput(await boundedBody(req, signal));
			} catch {
				return json(signal.aborted ? 408 : 400, { error: "invalid ranking request" });
			}
			if (!input) return json(400, { error: "invalid ranking request" });
			const settings = await untilAborted(signal, options.loadSettings);
			if (!allowed(settings)) return json(403, { error: "ranking blocked by judgment policy" });
			const now = Date.now();
			if (now - windowStart >= 60_000) {
				windowStart = now;
				windowRequests = 0;
			}
			if (windowRequests >= TOOL_DISCOVERY_LIMITS.requestsPerMinute)
				return json(429, { error: "ranking rate limit" });
			const policy = watchJudgmentPolicy(settings, signal, options.loadSettings);
			try {
				const questions: Record<string, NoulQuestion> = {};
				for (let index = 0; index < input.candidates.length; index++)
					questions[`candidate${index}`] = {
						type: "noul",
						instructions: prompt.render(relevancePrompt, {
							index,
							server: input.candidates[index].server,
							name: input.candidates[index].name,
						}),
					};
				questions.sufficient = { type: "noul", instructions: sufficientPrompt };
				const state = redactDecisionPayload({
					query: input.query,
					candidates: input.candidates.map(({ server, name, description, parameters }) => ({
						server,
						name,
						description,
						parameters,
					})),
				}).value;
				windowRequests++;
				const { result, ranked, route, provider, api, requestedModel, expectedResponseModel } = await resolveJudge({
					settings,
					registry: options.registry,
					inferenceSession: options.inferenceSession?.(),
					purpose: "tool-discovery-rank",
					onUsage: journalJudgmentUsage(options.usageLedger),
					telemetry: options.telemetry,
					costGate: options.costGate,
					cache: options.cache ?? sharedJudgmentCache(),
				}).withSystemOneCandidate(
					async (candidate, _kind, model) => {
						await policy.check();
						const { route, requestedModel, expectedResponseModel } = rankingRoute(model);
						const result = await candidate.judge({ state, questions }, { signal: policy.signal });
						policy.signal.throwIfAborted();
						if (!identityText(result.model) || !judgmentModelMatches(expectedResponseModel, result))
							throw new NativeJudgeResponseError("model-mismatch", model.provider);
						if (result.confidenceKind !== "distribution" || !probability(result.answers.sufficient?.noul))
							throw invalidRankingResponse(model.provider);
						const ranked = [];
						for (let index = 0; index < input.candidates.length; index++) {
							const relevance = result.answers[`candidate${index}`]?.noul;
							if (!probability(relevance)) throw invalidRankingResponse(model.provider);
							ranked.push({ id: input.candidates[index].id, relevance });
						}
						return {
							result,
							ranked,
							route,
							provider: model.provider,
							api: model.api,
							requestedModel,
							expectedResponseModel,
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
				logger.debug("Tool discovery ranking completed", {
					model: result.model,
					candidates: ranked.length,
					durationMs: Math.round(performance.now() - start),
					estimatedCostUsd: result.usage.cost.total,
				});
				return json(
					200,
					{
						version: 1,
						revision: input.revision,
						candidates: ranked,
						sufficient: result.answers.sufficient.noul,
						model: result.model,
						route,
						provider,
						api,
						requestedModel,
						expectedResponseModel,
						confidenceKind: result.confidenceKind,
						usage: {
							inputTokens: result.usage.input,
							outputTokens: result.usage.output,
							estimatedCostUsd: result.usage.cost.total,
						},
						durationMs: Math.round(performance.now() - start),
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
