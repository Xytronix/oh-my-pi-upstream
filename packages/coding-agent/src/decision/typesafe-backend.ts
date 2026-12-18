/* System One policy adapter bound to the configured judge role. */
import {
	TYPESAFE_MAX_RESPONSE_BYTES,
	TYPESAFE_RETRYABLE_STATUSES,
	NativeJudgeResponseError,
	judgmentModelMatches,
	judgmentResponseModelId,
	isTypeSafeModelAlias,
} from "@oh-my-pi/pi-ai/judgment/native";
import type { Model } from "@oh-my-pi/pi-ai";
import {
	resolveJudgmentBatchSharp,
	resolveJudgmentQuestionsMax,
	resolveJudgmentStateTokens,
} from "@oh-my-pi/pi-catalog/compat/judgment-questions";
import type { JudgmentState, Questions } from "@oh-my-pi/pi-ai/judgment";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { journalJudgmentUsage, resolveJudge, sharedJudgmentCache, type ChainJudge } from "../judgment";
import { cfgRetryFallbackChains } from "../session/settings";
import { createJudgmentPolicyScope } from "../judgment/config";
import {
	abstainBackendResult,
	backendAbortReason,
	createBackendResult,
	serializeDecisionQuestions,
} from "./backend-utils";
import { redactDecisionPayload } from "./redact";
import { resolveJudgmentEnabled, resolvePrivacyMode } from "./resolve";
import {
	MAX_CHOICE_OPTIONS,
	MAX_SCORE_LEVELS,
	MIN_SCORE_LEVELS,
	type DecisionBackend,
	type DecisionBackendStatus,
	type DecisionCallContext,
	type DecisionCapabilities,
	type DecisionError,
	type DecisionFeature,
	type DecisionPrepareContext,
} from "./types";
import { parseWireAnswers, validateDecisionPayload, validateDecisionResult } from "./validate";

const TERMINAL_STATUSES = new Set([401, 402, 403, 422]);

/** Planning limits for a judge whose catalog row assigns none (design C1). */
const DEFAULT_QUESTIONS_PER_REQUEST = 32;
/** OpenAI Decisions documents no question cap; this bounds one plan in practice. */
const UNCAPPED_QUESTIONS_PER_REQUEST = 1024;
const DEFAULT_STATE_TOKENS = 65_536;
const DEFAULT_SHARP_BATCH = 32;

const BASE_CAPABILITIES: DecisionCapabilities = {
	choice: true,
	score: true,
	noul: true,
	box: true,
	assets: true,
	headers: true,
	maxChoiceOptions: MAX_CHOICE_OPTIONS,
	maxScoreLevels: MAX_SCORE_LEVELS,
	batch: true,
	maxStateBytes: TYPESAFE_MAX_RESPONSE_BYTES,
	confidenceKind: "distribution",
};

/**
 * Capabilities planned against every judge in the chain, primary first. Callers size their
 * candidates before `decide()` reaches the chain, and a state too large for a fallback cannot be
 * split, so each limit is the smallest any chain judge accepts: whichever judge answers takes the
 * request in one call.
 */
export function judgeCapabilities(models: readonly Model[]): DecisionCapabilities {
	if (models.length === 0) return BASE_CAPABILITIES;
	const limits = models.map(model => ({
		questions:
			resolveJudgmentQuestionsMax(model) ??
			(model.api === "openai-decisions" ? UNCAPPED_QUESTIONS_PER_REQUEST : DEFAULT_QUESTIONS_PER_REQUEST),
		tokens: resolveJudgmentStateTokens(model) ?? DEFAULT_STATE_TOKENS,
		sharp: resolveJudgmentBatchSharp(model) ?? DEFAULT_SHARP_BATCH,
	}));
	return {
		...BASE_CAPABILITIES,
		maxQuestionsPerRequest: Math.min(...limits.map(limit => limit.questions)),
		maxStateTokens: Math.min(...limits.map(limit => limit.tokens)),
		sharpBatch: Math.min(...limits.map(limit => limit.sharp)),
	};
}

export function createTypesafeBackend(settings: Settings): DecisionBackend {
	let spend = 0;
	let calls = 0;
	let registry: ModelRegistry | undefined;
	let judge: ChainJudge | undefined;
	let preparedModels: readonly Model[] = [];
	let preparedIdentity = "judge-role-unavailable";
	let capabilities = BASE_CAPABILITIES;
	const spendByFeatureUsd: Partial<Record<DecisionFeature, number>> = {};
	let lastError: DecisionError | undefined;
	const prepare = (ctx: DecisionPrepareContext) => {
		registry = ctx.modelRegistry;
		judge = registry
			? resolveJudge({
					settings,
					registry,
					sessionId: ctx.sessionId,
					inferenceSession: ctx.inferenceSession,
					purpose: ctx.feature,
					// Same accounting as every other judge consumer: answers persist across turns and
					// sessions (keyed per model), billed attempts reach the journal and the cost gate.
					cache: sharedJudgmentCache(),
					onUsage: journalJudgmentUsage(ctx.sink),
					costGate: ctx.costGate,
					telemetry: ctx.telemetry,
				})
			: undefined;
		preparedModels = judge?.getSystemOneModels() ?? [];
		const model = preparedModels[0];
		capabilities = judgeCapabilities(preparedModels);
		if (!model) {
			preparedIdentity = "judge-role-unavailable";
			return;
		}
		const connection = new Bun.CryptoHasher("sha256")
			.update(
				stableStringifyJson(
					preparedModels.map(candidate => ({
						provider: candidate.provider,
						api: candidate.api,
						model: candidate.id,
						wire: candidate.requestModelId ?? candidate.id,
						expected: judgmentResponseModelId(candidate),
						baseUrl: candidate.baseUrl,
						headers: candidate.headers ? Object.entries(candidate.headers) : undefined,
					})),
				),
			)
			.digest("hex");
		preparedIdentity = `${model.requestModelId ?? model.id}|route=${model.provider}/${model.api}/${model.id}|connection=${connection}|judge=${settings.getModelRole("judge") ?? "@judge"}|fallback=${JSON.stringify(cfgRetryFallbackChains.get(settings).judge ?? [])}`;
	};
	return {
		id: "typesafe",
		prepare,
		get modelVersion() {
			return preparedIdentity;
		},
		get cacheable() {
			return (
				preparedModels.length > 0 &&
				preparedModels.every(
					model =>
						!model.resolveHeaders &&
						![model.requestModelId ?? model.id, judgmentResponseModelId(model)].some(identity =>
							isTypeSafeModelAlias(identity.replace(/^~?typesafe\//, "")),
						),
				)
			);
		},
		get capabilities() {
			return capabilities;
		},
		status(): DecisionBackendStatus {
			const model = preparedModels[0];
			const configured = model !== undefined && registry?.hasConfiguredAuth(model) === true;
			return {
				id: "typesafe",
				configured,
				availability: configured ? "available" : "unavailable",
				breaker: "closed",
				lastError,
				callsThisSession: calls,
				spendThisSessionUsd: spend,
				spendByFeatureUsd: { ...spendByFeatureUsd },
			};
		},
		async evaluate(req, ctx) {
			const policyScope = createJudgmentPolicyScope(settings, ctx.signal);
			ctx = { ...ctx, signal: policyScope.signal };
			try {
				prepare(ctx);
				if (!registry)
					return abstainBackendResult(
						createBackendResult(req, ctx, "typesafe", "judge-role-unavailable"),
						req,
						"no-credential",
					);
				const selectedModel = preparedModels[0];
				const result = createBackendResult(req, ctx, "typesafe", preparedIdentity);
				const abort = () => {
					const reason = backendAbortReason(ctx);
					return reason
						? abstainBackendResult(result, req, reason, {
								kind: reason === "cancelled" ? "cancelled" : "timeout",
								code: reason,
								retryable: false,
							})
						: undefined;
				};
				const earlyAbort = abort();
				if (earlyAbort) return earlyAbort;
				if (!resolveJudgmentEnabled(settings)) return abstainBackendResult(result, req, "disabled");
				const privacy = resolvePrivacyMode(settings);
				if (
					privacy === "no-network" ||
					privacy === "local-only" ||
					(privacy === "metadata" && ((req.state.tier ?? 3) > 2 || Object.keys(req.assets ?? {}).length > 0))
				)
					return abstainBackendResult(result, req, "privacy-blocked");
				if (!selectedModel || !judge) return abstainBackendResult(result, req, "no-credential");
				if (req.feature !== "manual" && req.questions.some(question => question.kind === "box"))
					return abstainBackendResult(result, req, "unsupported-by-backend");
				const questions = serializeDecisionQuestions(req);
				for (const question of req.questions) {
					if (question.kind === "choice" && question.candidates.length > MAX_CHOICE_OPTIONS)
						return abstainBackendResult(result, req, "too-many-options");
					if (
						question.kind === "score" &&
						(question.levels.length < MIN_SCORE_LEVELS || question.levels.length > MAX_SCORE_LEVELS)
					)
						return abstainBackendResult(result, req, "validation-failed", {
							kind: "validation",
							code: "invalid-score-levels",
							retryable: false,
						});
				}
				try {
					const outbound = redactDecisionPayload({ state: req.state.payload, questions }).value;
					const typedQuestions = outbound.questions as Questions;
					const raw = await judge.withSystemOneCandidate(
						async (candidate, _kind, model) => {
							const judged = await candidate.judge(
								{ state: outbound.state as JudgmentState, questions: typedQuestions, assets: req.assets },
								{ signal: ctx.signal, headers: req.headers },
							);
							if (!judgmentModelMatches(judgmentResponseModelId(model), judged))
								throw new NativeJudgeResponseError("model-mismatch");
							return {
								model: judged.model,
								api: judged.api,
								provider: judged.provider,
								requestedModel: judged.requestedModel,
								gatewayRoute: judged.gatewayRoute,
								answers: judged.answers,
								usage: {
									input_tokens: judged.usage.input,
									output_tokens: judged.usage.output,
									cost: judged.billedCostUsd ?? judged.usage.cost.total,
								},
							};
						},
						{
							signal: ctx.signal,
							// Half the remaining deadline per attempt, so a stalled primary leaves a fallback time to answer.
							...(preparedModels.length > 1
								? { timeoutMs: Math.max(1, Math.floor((ctx.deadlineAtMs - Date.now()) / 2)) }
								: {}),
							maxAttempts: ctx.retries + 1,
							onAttempt: () => {
								result.provenance.attempts++;
								calls++;
							},
						},
					);
					const payloadError = validateDecisionPayload(raw);
					if (payloadError) {
						lastError = payloadError;
						return abstainBackendResult(result, req, "validation-failed", payloadError);
					}
					const responseModel = raw.model;
					if (typeof responseModel !== "string" || responseModel.length === 0) {
						lastError = { kind: "malformed", code: "invalid-model", retryable: false };
						return abstainBackendResult(result, req, "validation-failed", lastError);
					}
					const usage = raw.usage;
					if (usage && typeof usage === "object") {
						const { input_tokens: input, output_tokens: output, cost } = usage as Record<string, unknown>;
						const inputTokens =
							typeof input === "number" && Number.isFinite(input) && input >= 0 ? input : undefined;
						const outputTokens =
							typeof output === "number" && Number.isFinite(output) && output >= 0 ? output : undefined;
						if (inputTokens !== undefined || outputTokens !== undefined)
							result.usage = { inputTokens, outputTokens };
						if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) {
							const estCostUsd = cost;
							result.usage = { inputTokens, outputTokens, estCostUsd };
							spend += estCostUsd;
							spendByFeatureUsd[req.feature] = (spendByFeatureUsd[req.feature] ?? 0) + estCostUsd;
						}
					}
					result.provenance.modelVersion = responseModel;
					result.provenance.api = raw.api;
					result.provenance.provider = raw.provider;
					result.provenance.requestedModel = raw.requestedModel;
					if (raw.gatewayRoute) result.provenance.gatewayRoute = raw.gatewayRoute;
					result.results = parseWireAnswers(raw, req, { confidenceKind: "native" }).results;
					const cancelled = abort();
					if (cancelled) return cancelled;
					result.timing.durationMs = Date.now() - result.timing.startedAtMs;
					lastError = undefined;
					result.results = validateDecisionResult(result, req).results;
					return result;
				} catch (error) {
					const cancelled = abort();
					if (cancelled) return cancelled;
					if (error instanceof NativeJudgeResponseError) {
						const code = error.code;
						lastError =
							code === "model-mismatch"
								? { kind: "validation", code, retryable: false }
								: { kind: "malformed", code, retryable: false };
						return abstainBackendResult(result, req, "validation-failed", lastError);
					}
					if (error instanceof AIError.MissingApiKeyError)
						return abstainBackendResult(result, req, "no-credential");
					const status = AIError.status(error);
					lastError =
						status === undefined
							? { kind: "transport", code: "transport-error", retryable: true }
							: {
									kind:
										status === 401 || status === 403
											? "auth"
											: status === 402
												? "quota"
												: status === 422
													? "validation"
													: status === 429
														? "rate-limit"
														: status === 529 || status === 503
															? "overload"
															: "transport",
									code: `http-${status}`,
									httpStatus: status,
									retryable:
										!TERMINAL_STATUSES.has(status) &&
										TYPESAFE_RETRYABLE_STATUSES.includes(
											status as (typeof TYPESAFE_RETRYABLE_STATUSES)[number],
										),
								};
					return abstainBackendResult(result, req, "backend-error", lastError);
				}
			} finally {
				policyScope.dispose();
			}
		},
	};
}
