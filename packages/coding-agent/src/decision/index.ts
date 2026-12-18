/**
 * The single public entry of the decision layer (report §5.3).
 *
 * `decide()` is the one function every surface calls. It owns the ordering of
 * the stages, and — critically — it owns the ONE absolute deadline: the signal
 * is created at entry, *before* state building, and every subsequent stage
 * (serialization, privacy, hashing, cache, breaker, the concurrency wait, the
 * call, validation and retries) runs under it (INVARIANT-I15). Retries consume
 * that same deadline; there is no per-attempt renewal.
 *
 * With `decision.backend=off` (the shipped default) or the feature's mode off,
 * `decide()` returns the policy's own fallback before any state is built, so
 * behavior and session records are byte-identical to not having the layer
 * (INVARIANT-I1).
 */

import { isTypeSafeModelAlias } from "@oh-my-pi/pi-ai/judgment/native";
import { logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { DecisionBreaker, MODEL_MISMATCH_CODE, type BreakerLimits } from "./breaker";
import {
	candidateCatalogueDigest,
	DecisionCache,
	decisionCacheKey,
	isCacheable,
	questionsDigest,
	type CatalogueDigests,
} from "./cache";
import { DecisionGuard } from "./guard";
import { buildDecisionLogRecord, writeDecisionLog, type DecisionLogSink } from "./log";
import { DECISION_POLICY_VERSION } from "./policy";
import { readTrustedGlobalSetting, resolveDecisionBackend, resolveFeatureConfig, resolvePrivacyMode } from "./resolve";
import { redactDecisionPayload } from "./redact";
import { buildDecisionResult, errorFromThrown } from "./result";
import {
	DECISION_CONTRACT_VERSION,
	type DecisionAbstainReason,
	type DecisionBackend,
	type DecisionBackendId,
	type DecisionCallContext,
	type DecisionCapabilities,
	type DecisionFeature,
	type DecisionMode,
	type DecisionOutcome,
	type DecisionPolicy,
	type DecisionPrivacyMode,
	type DecisionReasonCode,
	type DecisionRequest,
	type DecisionResult,
	type DecisionState,
} from "./types";
import { validateDecisionPayload, validateDecisionResult, validateUsage } from "./validate";
import type { ModelRegistry } from "../config/model-registry";
import type { InferenceSessionContext } from "@oh-my-pi/pi-ai";
import {
	cfgDecisionCircuitBreakerCooldownMs,
	cfgDecisionCircuitBreakerFailureThreshold,
	cfgDecisionCircuitBreakerHalfOpenProbes,
	cfgDecisionMaxDepth,
	cfgDecisionMaxSpawnDepth,
	cfgDecisionTypesafeApiKeyEnv,
} from "./settings";

export * from "./types";
export {
	DECISION_LAZY_BACKEND_FACTORIES,
	DECISION_LAZY_BACKEND_MODULES,
	isAuthorizedCompletionRecipient,
	readTrustedGlobalSetting,
	resolveBackendId,
	resolveCompletionRecipients,
	resolveDecisionBackend,
	resolveFeatureConfig,
	resolveMode,
	resolvePrivacyMode,
	resolveTypesafeConfig,
} from "./resolve";
export {
	consumeChoice,
	consumeNoul,
	consumeScore,
	DECISION_AUTHORITY,
	DECISION_POLICY_VERSION,
	DECISION_THRESHOLDS,
	deterministicTopK,
	getDecisionPolicy,
	registerDecisionPolicy,
	thresholdsFor,
} from "./policy";
export { abstainAll, buildDecisionResult, errorFromThrown } from "./result";
export { parseWireAnswers, validateDecisionResult } from "./validate";
export { redactDecisionPayload, redactDecisionText } from "./redact";
export { classifyBreakerSignal, DecisionBreaker } from "./breaker";
export { DecisionCache, decisionCacheKey } from "./cache";
export { DecisionGuard } from "./guard";
export { buildDecisionLogRecord, writeDecisionLog, writeDecisionOutcome, type DecisionLogSink } from "./log";
export { lexicalRank } from "./deterministic-backend";

/**
 * What a caller supplies. Retry policy and feature configuration stay resolved
 * here; manual callers may only lower the configured absolute deadline.
 */
export interface DecisionEntryContext {
	settings: Settings;
	sessionId: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	/** The caller's own cancellation signal (`#abortInProgress`, tool dispatch). */
	signal?: AbortSignal;
	/** Prompt generation + sequence at build time: the staleness identity. */
	generation: number;
	sequence: number;
	agentKind: "main" | "sub";
	isAdvisorSession: boolean;
	depth: number;
	/** Decision-caused spawn depth; omit for an ordinary call. */
	decisionDepth?: number;
	/** Session journal sink; omit to run unlogged. A usage-ledger sink also receives the judge's billed attempts. */
	sink?: DecisionLogSink;
	/** The session tree's cost gate; the judge checks and charges it per attempt. */
	costGate?: DecisionCallContext["costGate"];
	/** Host telemetry for the judge's per-attempt spans. */
	telemetry?: DecisionCallContext["telemetry"];
	/** Catalogue digests for the cache key (§5.8). */
	catalogues?: CatalogueDigests;
	/** Required by the `completion` backend; it cannot rebuild one. */
	modelRegistry?: ModelRegistry;
	/**
	 * DI seam: use this backend instead of resolving one from settings.
	 *
	 * The eval helpers and the tests need to drive a known backend without
	 * mutating global settings; the settings still decide *whether* the layer
	 * runs at all (`decision.backend`/`mode` are checked first), so this cannot
	 * turn the layer on.
	 */
	backend?: DecisionBackend;
	/** Optional per-call budget, capped by the configured feature deadline. */
	deadlineMs?: number;
	/** Native request content/options, subject to the same manual decision gates. */
	assets?: DecisionRequest["assets"];
	headers?: DecisionRequest["headers"];
	now?: () => number;
	/** Live identity read at apply time. Missing/departed session returns undefined. */
	currentSnapshot?: () =>
		| (Pick<DecisionState, "snapshotId" | "workspaceId" | "permissionScopeId"> & {
				generation: number;
				sequence: number;
		  })
		| undefined;
	/** Observe the completed decision id without changing the generic outcome contract. */
	onFinished?: (decisionId: string, outcome: DecisionOutcome<unknown>) => void;
	/** Observe a computed shadow result inside the detached task; never runs on the foreground path. */
	onShadowResult?: (outcome: DecisionOutcome<unknown>) => void | Promise<void>;
}
/** Per-Settings runtime state: breaker, cache and guard limits. */
export interface DecisionRuntime {
	breaker: DecisionBreaker;
	cache: DecisionCache;
	guard: DecisionGuard;
}

const runtimes = new WeakMap<Settings, DecisionRuntime>();
const runtimeVersions = new WeakMap<
	Settings,
	{ revision: number; credential: string | undefined; storedCredentialIds?: string }
>();

function limitsFrom(settings: Settings): { breaker: Partial<BreakerLimits>; maxDepth: number; maxSpawnDepth: number } {
	return {
		breaker: {
			failureThreshold: cfgDecisionCircuitBreakerFailureThreshold.get(settings),
			cooldownMs: cfgDecisionCircuitBreakerCooldownMs.get(settings),
			halfOpenProbes: cfgDecisionCircuitBreakerHalfOpenProbes.get(settings),
		},
		maxDepth: cfgDecisionMaxDepth.get(settings),
		maxSpawnDepth: cfgDecisionMaxSpawnDepth.get(settings),
	};
}

export function getDecisionRuntime(settings: Settings, registry?: ModelRegistry): DecisionRuntime {
	const envName = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKeyEnv);
	const credential = typeof envName === "string" ? process.env[envName] : undefined;
	const version = runtimeVersions.get(settings);
	// Credential row identities change after /login; no bearer material enters cache keys or logs.
	const storedCredentialIds = registry
		? registry.authStorage.credentials
				.list("typesafe")
				.map(row => row.id)
				.sort((a, b) => a - b)
				.join(",")
		: version?.storedCredentialIds;
	const existing = runtimes.get(settings);
	if (
		existing &&
		version?.revision === settings.revision &&
		version.credential === credential &&
		version.storedCredentialIds === storedCredentialIds
	)
		return existing;
	const limits = limitsFrom(settings);
	const runtime: DecisionRuntime = {
		breaker: new DecisionBreaker(limits.breaker),
		cache: new DecisionCache(),
		guard: new DecisionGuard({ maxDepth: limits.maxDepth, maxSpawnDepth: limits.maxSpawnDepth }),
	};
	runtimes.set(settings, runtime);
	runtimeVersions.set(settings, { revision: settings.revision, credential, storedCredentialIds });
	return runtime;
}

/** Session switch / branch / compaction drops the in-memory cache (§5.8). */
export function invalidateDecisionCache(settings: Settings): void {
	runtimes.get(settings)?.cache.invalidateAll();
}

export function __resetDecisionRuntimeForTesting(settings: Settings): void {
	runtimes.delete(settings);
}

// ═══════════════════════════════════════════════════════════════════════════
// Shadow scheduling
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Run `fn` after the foreground boundary, never awaiting it.
 *
 * `setTimeout(…, 1)` — a non-zero delay — is deliberate: a zero-delay
 * scheduler body runs synchronously up to its first `await`, which would put
 * shadow work back on the foreground path. The guarantee is therefore
 * "measured, not asserted" (INVARIANT-I16): the deferred task starts on a
 * later tick and its first statement is an `await`.
 */
export function scheduleShadow(fn: () => Promise<unknown> | unknown, delayMs = 1): void {
	const timer = setTimeout(
		() => {
			void (async () => {
				await Promise.resolve();
				try {
					await fn();
				} catch (error) {
					logger.warn("decision: shadow evaluation failed", { error: String(error) });
				}
			})();
		},
		Math.max(1, delayMs),
	);
	// Never hold the process open for a shadow decision.
	timer.unref?.();
}

// ═══════════════════════════════════════════════════════════════════════════
// decide()
// ═══════════════════════════════════════════════════════════════════════════

const REASON_BY_ABSTAIN: Record<DecisionAbstainReason, DecisionReasonCode> = {
	"backend-off": "disabled",
	disabled: "disabled",
	shadow: "shadow_only",
	"breaker-open": "breaker_open",
	"recursion-guard": "recursion_guard",
	"privacy-blocked": "privacy_blocked",
	"state-too-large": "state_too_large",
	"deadline-exceeded": "deadline_exceeded",
	cancelled: "cancelled",
	"validation-failed": "validation_failed",
	"missing-answer": "incomplete_answer_set",
	"below-threshold": "below_threshold",
	contradictory: "contradictory",
	"catalogue-empty": "catalogue_empty",
	"catalogue-too-large": "catalogue_too_large",
	"spend-cap": "spend_cap",
	"stale-snapshot": "stale_snapshot",
	"unsupported-by-backend": "unsupported_by_backend",
	"no-credential": "disabled",
	"too-many-options": "catalogue_too_large",
	"backend-error": "validation_failed",
	"deterministic-sufficient": "deterministic_sufficient",
	"incomplete-answer-set": "incomplete_answer_set",
};

/** Canonical templated reason for an abstention across core and manual surfaces. */
export function decisionReasonForAbstain(reason: DecisionAbstainReason): DecisionReasonCode {
	return REASON_BY_ABSTAIN[reason];
}

function abstainOutcome<TIn, TOut>(
	policy: DecisionPolicy<TIn, TOut>,
	input: TIn,
	reason: DecisionAbstainReason,
): DecisionOutcome<TOut> {
	if (reason === "cancelled" || reason === "stale-snapshot") {
		return { applied: undefined, reason: decisionReasonForAbstain(reason) };
	}
	// The policy supplies the value (existing behavior); the layer names why.
	return { ...policy.fallback(input, reason), reason: decisionReasonForAbstain(reason) };
}

/** Privacy gate (§5.9). Open by default: `full-context` blocks nothing. */
function privacyBlocks(mode: DecisionPrivacyMode, backendId: string, state: DecisionState): boolean {
	if (backendId === "off" || backendId === "deterministic") return false;
	if (mode === "no-network") return true;
	if (mode === "local-only") return backendId === "typesafe";
	if (mode === "metadata") return (state.tier ?? 3) > 2;
	return false;
}

// Per-feature in-flight counters for `decision.<feature>.concurrency`.
const inFlight = new Map<DecisionFeature, number>();

async function acquireSlot(feature: DecisionFeature, limit: number, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return false;
	if (limit <= 0) return true;
	while ((inFlight.get(feature) ?? 0) >= limit) {
		if (signal.aborted) return false;
		const waited = await new Promise<boolean>(resolve => {
			const finish = (acquired: boolean) => {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				resolve(acquired);
			};
			const abort = () => finish(false);
			const timer = setTimeout(() => finish(true), 5);
			signal.addEventListener("abort", abort, { once: true });
		});
		if (!waited) return false;
	}
	if (signal.aborted) return false;
	inFlight.set(feature, (inFlight.get(feature) ?? 0) + 1);
	return true;
}

function releaseSlot(feature: DecisionFeature): void {
	const current = inFlight.get(feature) ?? 0;
	if (current <= 1) inFlight.delete(feature);
	else inFlight.set(feature, current - 1);
}

export function __resetDecisionConcurrencyForTesting(): void {
	inFlight.clear();
}

/**
 * The capabilities `decide()` checks for `feature`, bound to this entry's judge
 * route, so a caller can size its candidates before building questions.
 */
export async function resolveDecisionCapabilities(
	feature: DecisionFeature,
	entry: DecisionEntryContext,
): Promise<DecisionCapabilities> {
	const backend = entry.backend ?? (await resolveDecisionBackend(entry.settings, feature)).backend;
	backend.prepare?.({
		feature,
		sessionId: entry.sessionId,
		inferenceSession: entry.inferenceSession,
		modelRegistry: entry.modelRegistry,
		sink: entry.sink,
		costGate: entry.costGate,
		telemetry: entry.telemetry,
	});
	return backend.capabilities;
}

/**
 * Ask the layer for a decision.
 *
 * Stage order (report §5.3) — every stage after step 2 runs under the entry
 * deadline created in step 3:
 *   1. feature mode + backend id (off ⇒ return, nothing allocated)
 *   2. recursion guard
 *   3. entry deadline
 *   4. `buildState` (undefined ⇒ deterministic answer exists ⇒ no call)
 *   5. redaction + privacy tier
 *   6. `maxStateBytes`
 *   7. `buildQuestions` + capability negotiation
 *   8. cache
 *   9. breaker
 *  10. concurrency slot
 *  11. `backend.evaluate` with retries inside the deadline
 *  12. validation → `policy.decide` → mode gating
 *  13. decision-log record
 */
export async function decide<TIn, TOut>(
	policy: DecisionPolicy<TIn, TOut>,
	input: TIn,
	entry: DecisionEntryContext,
): Promise<DecisionOutcome<TOut>> {
	const now = entry.now ?? Date.now;
	const startedAtMs = now();
	const resolved = resolveFeatureConfig(entry.settings, policy.feature);
	if (resolved.backendId === "off") return abstainOutcome(policy, input, "backend-off");
	if (resolved.mode === "off") return abstainOutcome(policy, input, "disabled");
	const mode =
		resolved.mode !== "shadow" && policy.thresholds[resolved.backendId] === undefined ? "shadow" : resolved.mode;
	const requestedDeadlineMs =
		entry.deadlineMs === undefined
			? resolved.deadlineMs
			: Math.max(0, Math.min(resolved.deadlineMs, entry.deadlineMs));
	const config = { ...resolved, mode, deadlineMs: requestedDeadlineMs };
	const deadlineAtMs = startedAtMs + config.deadlineMs;
	const entryDeadline = AbortSignal.timeout(Math.max(0, Math.ceil(deadlineAtMs - now())));
	const signal = AbortSignal.any([entry.signal ?? new AbortController().signal, entryDeadline]);
	const decisionId = crypto.randomUUID();
	const runtime = getDecisionRuntime(entry.settings, entry.modelRegistry);
	const ctx: DecisionCallContext = {
		signal,
		deadlineAtMs,
		retries: config.retries,
		generation: entry.generation,
		sequence: entry.sequence,
		sessionId: entry.sessionId,
		inferenceSession: entry.inferenceSession,
		agentKind: entry.agentKind,
		isAdvisorSession: entry.isAdvisorSession,
		depth: entry.depth,
		decisionDepth: entry.decisionDepth ?? 0,
		feature: policy.feature,
		config,
		modelRegistry: entry.modelRegistry,
		sink: entry.sink,
		costGate: entry.costGate,
		telemetry: entry.telemetry,
	};
	const stopReason = (): DecisionAbstainReason | undefined => {
		if (entry.signal?.aborted) return "cancelled";
		if (signal.aborted || now() >= deadlineAtMs) return "deadline-exceeded";
		return undefined;
	};
	const run = async (): Promise<DecisionOutcome<TOut>> => {
		const earlyStop = stopReason();
		if (earlyStop) return abstainOutcome(policy, input, earlyStop);
		const admission = runtime.guard.check(ctx);
		if (!admission.allowed) return abstainOutcome(policy, input, "recursion-guard");
		return runtime.guard.run(admission.depth, async () => {
			const callCtx = { ...ctx, depth: admission.depth };
			let breakerLease: DecisionBackendId | undefined;
			try {
				const rawState = policy.buildState(input, callCtx);
				const afterBuild = stopReason();
				if (afterBuild) return abstainOutcome(policy, input, afterBuild);
				if (!rawState) return abstainOutcome(policy, input, "deterministic-sufficient");
				const redaction = redactDecisionPayload(rawState.payload);
				const state: DecisionState = {
					...rawState,
					payload: redaction.value,
					bytes:
						Buffer.byteLength(JSON.stringify(redaction.value)) +
						Object.values(entry.assets ?? {}).reduce(
							(bytes, asset) =>
								bytes + ("data" in asset ? asset.data.size : Buffer.byteLength(asset.data_base64)),
							0,
						),
					redactedFields: [...rawState.redactedFields, ...redaction.redactedFields],
					tier: entry.assets && Object.keys(entry.assets).length > 0 ? 3 : rawState.tier,
				};
				const privacyMode = resolvePrivacyMode(entry.settings);
				if (privacyBlocks(privacyMode, config.backendId, state))
					return abstainOutcome(policy, input, "privacy-blocked");
				if (state.bytes > config.maxStateBytes) return abstainOutcome(policy, input, "state-too-large");
				const questions = policy.buildQuestions(input, state);
				if (questions.length === 0) return abstainOutcome(policy, input, "catalogue-empty");
				if (
					questions.some(question => question.kind === "box") &&
					(policy.feature !== "manual" || policy.authority !== "recommend")
				)
					return abstainOutcome(policy, input, "unsupported-by-backend");
				const request: DecisionRequest = {
					contractVersion: DECISION_CONTRACT_VERSION,
					feature: policy.feature,
					state,
					questions,
					policyVersion: policy.policyVersion,
					assets: entry.assets,
					headers: entry.headers,
				};
				let backend: DecisionBackend;
				try {
					backend =
						entry.backend ??
						(await underSignal(resolveDecisionBackend(entry.settings, policy.feature), signal)).backend;
				} catch (error) {
					if (signal.aborted) return abstainOutcome(policy, input, stopReason() ?? "cancelled");
					throw error;
				}
				backend.prepare?.(callCtx);
				const requestedModelVersion =
					backend.id === "completion" ? config.model || backend.modelVersion : backend.modelVersion;
				const finish = (outcome: DecisionOutcome<TOut>): DecisionOutcome<TOut> => {
					if (config.log !== "off")
						logDecision(
							policy,
							entry,
							{
								decisionId,
								mode,
								backend: backend.id,
								requestedModelVersion,
								request,
								result: outcome.result,
								outcomeReason: outcome.reason,
								proposed: idsOf(outcome.proposed),
								applied: idsOf(outcome.applied),
							},
							startedAtMs,
							now,
						);
					entry.onFinished?.(decisionId, outcome);
					return outcome;
				};
				const fail = (reason: DecisionAbstainReason, result?: DecisionResult) =>
					finish({ ...abstainOutcome(policy, input, reason), result });
				const capabilities = backend.capabilities;
				if (questions.some(question => !capabilities[question.kind])) return fail("unsupported-by-backend");
				if (
					(request.assets && Object.keys(request.assets).length > 0 && !capabilities.assets) ||
					(request.headers && Object.keys(request.headers).length > 0 && !capabilities.headers)
				)
					return fail("unsupported-by-backend");
				if (state.bytes > capabilities.maxStateBytes) return fail("state-too-large");
				if (
					questions.some(
						question =>
							(question.kind === "choice" && question.candidates.length > capabilities.maxChoiceOptions) ||
							(question.kind === "score" && question.levels.length > capabilities.maxScoreLevels),
					)
				)
					return fail("catalogue-too-large");
				const requestedModel =
					backend.id === "completion"
						? `${config.model}|${modelRoleIdentity(entry.settings)}`
						: requestedModelVersion;
				const wireModel = requestedModelVersion.split("|", 1)[0].replace(/^~?typesafe\//, "");
				const cacheable =
					isCacheable(request) &&
					backend.cacheable !== false &&
					!(backend.id === "typesafe" && isTypeSafeModelAlias(wireModel));
				const cacheKey = cacheable
					? decisionCacheKey({
							feature: policy.feature,
							policyVersion: policy.policyVersion,
							backendId: backend.id,
							modelVersion: backend.modelVersion,
							requestedModel,
							privacyMode,
							request,
							...entry.catalogues,
						})
					: undefined;
				let result = cacheKey ? runtime.cache.get(cacheKey) : undefined;
				const cacheHit = result !== undefined;
				const beforeCall = stopReason();
				if (beforeCall) return fail(beforeCall);
				if (!result) {
					const status = backend.status();
					if (
						(status.spendByFeatureUsd
							? (status.spendByFeatureUsd[policy.feature] ?? 0)
							: status.spendThisSessionUsd) >= config.spendCapUsd &&
						backend.id !== "deterministic"
					)
						return fail("spend-cap");
					if (!runtime.breaker.check(policy.feature, backend.id).allowed) return fail("breaker-open");
					breakerLease = backend.id;
					const admitted = await acquireSlot(policy.feature, config.concurrency, signal);
					if (!admitted) {
						return fail(stopReason() ?? "deadline-exceeded");
					}
					try {
						const queuedStop = stopReason();
						if (queuedStop) return fail(queuedStop);
						result = await evaluateWithinDeadline(backend, request, callCtx, startedAtMs, now);
					} finally {
						releaseSlot(policy.feature);
					}
					const afterCall = stopReason();
					if (afterCall && !result.error)
						result = {
							...result,
							error: { kind: afterCall === "cancelled" ? "cancelled" : "timeout", retryable: false },
						};
					if (result.error) {
						runtime.breaker.recordFailure(policy.feature, backend.id, result.error);
						breakerLease = undefined;
						return fail(
							result.error.kind === "cancelled"
								? "cancelled"
								: result.error.kind === "timeout"
									? "deadline-exceeded"
									: "backend-error",
							result,
						);
					}
				}
				const malformed = validateDecisionPayload(result);
				if (malformed) {
					runtime.breaker.recordFailure(policy.feature, backend.id, malformed);
					breakerLease = undefined;
					return fail("validation-failed", { ...result, error: malformed, results: {} });
				}
				const validation = validateDecisionResult(
					result,
					request,
					backend.id === "typesafe" || backend.id === "completion" ? undefined : requestedModelVersion,
				);
				const validated: DecisionResult = {
					...result,
					results: validation.results,
					usage: validateUsage(result.usage, validation.violations),
					provenance: {
						...result.provenance,
						snapshotId: state.snapshotId,
						workspaceId: state.workspaceId,
						permissionScopeId: state.permissionScopeId,
						cacheHit,
					},
					timing: { startedAtMs, durationMs: now() - startedAtMs, deadlineMs: config.deadlineMs, timedOut: false },
				};
				if (validation.modelMismatch) {
					runtime.breaker.recordFailure(policy.feature, backend.id, {
						kind: "validation",
						code: MODEL_MISMATCH_CODE,
						retryable: false,
					});
					breakerLease = undefined;
					return fail("validation-failed", validated);
				}
				if (validation.incompleteAnswerSet) {
					runtime.breaker.recordFailure(policy.feature, backend.id, { kind: "validation", retryable: false });
					breakerLease = undefined;
					return fail("incomplete-answer-set", validated);
				}
				if (
					mode === "automatic" &&
					validation.violations.some(value => value.endsWith("probabilities_unreliable"))
				) {
					return finish({
						...abstainOutcome(policy, input, "validation-failed"),
						reason: "probabilities_unreliable",
						result: validated,
					});
				}
				if (
					mode === "automatic" &&
					validation.violations.some(value => value.endsWith("confidence_out_of_range"))
				) {
					return fail("below-threshold", validated);
				}
				if (
					mode === "automatic" &&
					capabilities.confidenceKind === "distribution" &&
					Object.values(validated.results).some(
						row =>
							row.answer &&
							(row.answer.kind === "choice" || row.answer.kind === "score") &&
							(row.answer.confidenceKind !== "distribution" || row.answer.confidence === undefined),
					)
				) {
					return fail("below-threshold", validated);
				}
				const beforePolicy = stopReason();
				if (beforePolicy) return fail(beforePolicy, validated);
				const outcome = policy.decide(validated, input);
				// Apply-time, not receive-time: policy consumption itself may cross a
				// session/permission boundary. Cancellation and staleness take no action.
				const current = entry.currentSnapshot ? entry.currentSnapshot() : policy.buildState(input, callCtx);
				const afterPolicy = stopReason();
				if (afterPolicy) return fail(afterPolicy, validated);
				if (
					!current ||
					current.snapshotId !== state.snapshotId ||
					current.workspaceId !== state.workspaceId ||
					current.permissionScopeId !== state.permissionScopeId ||
					("generation" in current && current.generation !== ctx.generation) ||
					("sequence" in current && current.sequence !== ctx.sequence) ||
					entry.generation !== ctx.generation ||
					entry.sequence !== ctx.sequence
				)
					return fail("stale-snapshot", validated);
				if (!cacheHit) {
					runtime.breaker.recordSuccess(policy.feature, backend.id);
					breakerLease = undefined;
					if (cacheKey && validation.violations.length === 0 && !validated.provenance.gatewayRoute)
						runtime.cache.set(cacheKey, validated);
				}
				return finish(
					mode === "automatic"
						? { ...outcome, result: validated }
						: {
								proposed: outcome.proposed ?? outcome.applied,
								reason: mode === "shadow" ? "shadow_only" : "suggest_only",
								result: validated,
							},
				);
			} finally {
				if (breakerLease) runtime.breaker.recordFailure(policy.feature, breakerLease, undefined);
			}
		});
	};
	if (mode === "shadow") {
		if (!runtime.guard.check(ctx).allowed) return abstainOutcome(policy, input, "recursion-guard");
		scheduleShadow(async () => {
			const outcome = await run();
			await entry.onShadowResult?.(outcome);
		});
		return abstainOutcome(policy, input, "shadow");
	}
	return run();
}

/** Stable digest input for the configured role → model map. */
function modelRoleIdentity(settings: Settings): string {
	const roles = settings.getModelRoles();
	return Object.keys(roles)
		.sort()
		.map(role => `${role}=${roles[role]}`)
		.join(",");
}

function idsOf(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.filter((entry): entry is string => typeof entry === "string");
	return [];
}

/** Reject at the shared deadline even if a backend ignores cancellation. */
function underSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		pending.then(
			value => {
				signal.removeEventListener("abort", abort);
				resolve(value);
			},
			error => {
				signal.removeEventListener("abort", abort);
				reject(error);
			},
		);
	});
}

/** The backend owns retries/Retry-After; never multiply its attempt budget. */
async function evaluateWithinDeadline(
	backend: DecisionBackend,
	request: DecisionRequest,
	ctx: DecisionCallContext,
	startedAtMs: number,
	now: () => number,
): Promise<DecisionResult> {
	try {
		return await underSignal(backend.evaluate(request, ctx), ctx.signal);
	} catch (thrown) {
		const error = errorFromThrown(thrown, ctx.signal);
		return buildDecisionResult({
			request,
			backend: backend.id,
			modelVersion: backend.modelVersion,
			results: {},
			startedAtMs,
			deadlineMs: ctx.config.deadlineMs,
			error,
			timedOut: error.kind === "timeout",
			now,
		});
	}
}

interface LogInput {
	decisionId: string;
	requestedModelVersion: string;
	mode: DecisionMode;
	backend: DecisionBackendId;
	request: DecisionRequest;
	result?: DecisionResult;
	reason?: DecisionAbstainReason;
	outcomeReason?: DecisionReasonCode;
	proposed?: string[];
	applied?: string[];
}

function logDecision<TIn, TOut>(
	policy: DecisionPolicy<TIn, TOut>,
	entry: DecisionEntryContext,
	input: LogInput,
	startedAtMs: number,
	now: () => number,
): void {
	writeDecisionLog(
		entry.sink,
		buildDecisionLogRecord({
			decisionId: input.decisionId,
			feature: policy.feature,
			mode: input.mode,
			authority: policy.authority,
			backend: input.backend,
			requestedModelVersion: input.requestedModelVersion,
			policyVersion: policy.policyVersion,
			candidateCatalogueHash: candidateCatalogueDigest(input.request.questions),
			questionHash: questionsDigest(input.request.questions),
			skillCatalogueDigest: entry.catalogues?.skillCatalogueDigest,
			toolCatalogueDigest: entry.catalogues?.toolCatalogueDigest,
			result: input.result,
			abstainReason: input.reason,
			reason: input.outcomeReason ?? (input.reason ? REASON_BY_ABSTAIN[input.reason] : "applied"),
			proposed: input.proposed,
			applied: input.applied,
			stateBytes: input.request.state.bytes,
			redactedFields: input.request.state.redactedFields,
			snapshotId: input.request.state.snapshotId,
			workspaceId: input.request.state.workspaceId,
			permissionScopeId: input.request.state.permissionScopeId,
			deadlineMs: input.result?.timing.deadlineMs ?? 0,
			durationMs: now() - startedAtMs,
		}),
	);
}

/** Policy generation exported for `/decision status` and the log record. */
export const DECISION_LAYER_POLICY_VERSION = DECISION_POLICY_VERSION;
