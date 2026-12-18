/**
 * Resolves typed judgments through the configured native `judge` model role.
 * Dispatch resolves afresh so catalog discovery, role edits, and credential
 * changes take effect immediately without recreating feature consumers.
 * Primary-model pricing estimates alone reuse {@link CANDIDATE_TTL_MS}.
 *
 * Only native judgment APIs are eligible, in configured role order. Every
 * provider attempt is attributed exactly once by {@link nativeJudge}, reaching
 * both {@link JudgeDeps.onUsage} and one `judgment` telemetry span.
 */
import {
	type AgentTelemetry,
	type AgentTelemetryConfig,
	recordJudgmentTelemetry,
	resolveTelemetry,
} from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type AssistantMessage,
	type BoxEdges,
	checkBoxQuestions,
	createNativeJudge,
	idMap,
	type ImageContent,
	type InferenceSessionContext,
	isGatewayCredentialsExhausted,
	isJudgmentApi,
	isTypeSafeModelAlias,
	judgmentAssetsFor,
	judgmentImagesWithin,
	judgmentResponseModelId,
	typeSafeModelMatches,
	validateJudgmentRequest,
	nativeJudgmentImageBounds,
	nativeJudgmentSupportsBoxes,
	type Judge,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentGatewayRoute,
	type JudgmentResult,
	type Model,
	type NativeJudge,
	type NativeJudgeCallOptions,
	type NativeJudgeOptions,
	type Question,
	type Questions,
	TYPESAFE_PROVIDER,
	tokenUsage,
	type Usage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { isEmbeddedImageContent } from "@oh-my-pi/pi-ai/images/shared";
import { cascadeRulesRevision } from "@oh-my-pi/pi-catalog/compat/cascade";
import { collapsedVariantAliasRevision } from "@oh-my-pi/pi-catalog/compat/collapse";
import type { JudgmentImageInput } from "@oh-my-pi/pi-catalog/compat/judgment-images";
import { calculateCost, getModelPricingStatus } from "@oh-my-pi/pi-catalog/models";
import { logger, stableStringifyJson, untilAborted } from "@oh-my-pi/pi-utils";
import { type FittedImage, fitImage } from "../utils/image-resize";
import { cfgNoJudge, cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { cfgDisabledProviders } from "../config/model-settings";
import {
	formatModelStringWithRouting,
	resolveModelRoleValue,
	resolveRoleChain,
	type RoleChainCandidate,
} from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { readTrustedGlobalSetting, resolveJudgmentEnabled, resolvePrivacyMode } from "../decision/resolve";
import { redactDecisionPayload } from "../decision/redact";
import { createJudgmentPolicyScope, isTypeSafeProviderEnabled, recordJudgmentModel } from "./config";
import { cfgJudgmentAttemptTimeoutMs, cfgJudgmentHedgeAfterMs } from "./settings";
import type { CostGateApi } from "../session/cost-gate";
import type { JudgmentRecord, JudgmentRecordAnswer } from "../session/session-entries";
import { isModelUsageLedger, type ModelUsageLedger } from "../session/model-usage-journal";
import { type JudgmentCache, judgmentStateId, sharedJudgmentCache } from "./cache";

export * from "./cache";

/** Usage of one billed judgment attempt, recorded on the session ledger by callers. */
export interface JudgmentUsage {
	/** Why the judgment ran; see {@link JudgeDeps.purpose}. */
	purpose: string;
	/** Ledger role; native System One attempts record `judge`. */
	role: string;
	api: string;
	provider: string;
	/**
	 * The catalog id of the model the attempt requested, on success and failure
	 * alike, so per-model rates are not split across two identities.
	 */
	model: string;
	/** The model id the response named, when the attempt was answered. */
	responseModel?: string;
	usage: Usage;
	stopReason: AssistantMessage["stopReason"];
	errorMessage?: string;
	gatewayRequestId?: string;
	gatewayRequestIds?: string[];
	/** Wall time of the provider request in milliseconds. */
	duration?: number;
	/** What a native judge was asked and answered; prompted backends report usage only. */
	judgment?: JudgmentRecord;
}

export interface JudgeDeps {
	settings: Settings;
	registry: ModelRegistry;
	/** The session's active model; under `--no-judge` or `--offline` only judges on its provider run. */
	sessionModel?: Model;
	sessionId?: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	/** Why the judgment runs (`find`, `ttsr`, `judge_batch`, …); labels ledger entries and telemetry spans. */
	purpose: string;
	/**
	 * Receives every billed attempt exactly once — failed ones included, cache
	 * hits never — and every answered on-device completion with zero usage.
	 * Wire {@link journalJudgmentUsage} here to bill the session.
	 */
	onUsage?: (usage: JudgmentUsage) => void;
	/** Host telemetry; every attempt, cache hits included, emits one `judgment` span. */
	telemetry?: AgentTelemetryConfig;
	/** Answer cache for native judgments; omitted runs every question against the provider. */
	cache?: JudgmentCache;
	/** The session tree's cost gate: refuses each candidate attempt at the cap and adds billed attempts' cost. */
	costGate?: CostGateApi;
	/**
	 * Model selector tried first, as an explicit candidate, before the `judge` role chain
	 * (which follows without duplicates). Resolved against the judge role's candidate pool
	 * with role-value syntax; a selector matching nothing is logged once and ignored.
	 */
	leadModel?: string;
}

type CandidateOptions = JudgeOptions &
	Pick<
		NativeJudgeOptions,
		"fetch" | "timeoutMs" | "requireResponseModel" | "maxAttempts" | "onAttempt" | "maxResponseBytes"
	>;

/**
 * One attempt as observed by a backend wrapper, before {@link ChainJudge}
 * stamps its purpose. `questions`/`cachedQuestions` are set by native
 * judgments, which consult the answer cache.
 */
interface JudgmentAttempt extends Omit<JudgmentUsage, "purpose"> {
	startedAt: number;
	questions?: number;
	cachedQuestions?: number;
}

/**
 * Build a {@link JudgeDeps.onUsage} that journals every billed judgment attempt
 * as a `model_usage` entry beneath the session leaf at record time, so
 * `getSessionStats()` counts it in session totals. Attempts that land after
 * the session changes are dropped by the ledger. Returns `undefined` when the
 * journal cannot record usage.
 */
export function journalJudgmentUsage(manager: Partial<ModelUsageLedger> | undefined): JudgeDeps["onUsage"] {
	if (!isModelUsageLedger(manager)) return undefined;
	const sessionId = manager.getSessionId();
	return usage => {
		manager.appendModelUsage(usage, { sessionId, parentId: manager.getLeafId() });
	};
}

/**
 * How long a candidate stays skipped after a rejection that may clear on the
 * route's side: a 404 (or a 400 naming the model as unserved) for a model the route no longer serves, or a gateway's
 * 502 `upstream_credentials_exhausted`. Every judgment rebuilds the chain,
 * so without this each call re-pays the rejected request (plus a
 * credential-rotation round trip) before reaching the next candidate.
 * Account (401/402/403) and region (451) rejections last for the process:
 * they clear only when the user changes credentials, billing, or network.
 */
const CANDIDATE_REJECTION_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * A timed-out route is a transient failure, not an account rejection. Share a
 * short cooldown across judges in the same session so a cascade pays for one
 * hang, not one per judgment. Other sessions still probe independently.
 */
const CANDIDATE_TIMEOUT_COOLDOWN_MS = 30_000;
/** Bound registry-owned session/route cooldown entries; expired entries are pruned on dispatch. */
const MAX_TIMEOUT_COOLDOWNS = 64;
/**
 * How long a primary-model pricing estimate is reused. Resolution filters the
 * full catalog synchronously, so concurrent estimates share the work. Native
 * dispatch always resolves afresh to match the live pre-call route identity.
 */
const CANDIDATE_TTL_MS = 1_000;
/** Skip-until timestamps and reasons keyed by routed model identity, carried by the registry that produced the rejection. */
const kRejections = Symbol("judgment.rejections");
const kRejectionListeners = Symbol("judgment.rejectionListeners");
const kTimeouts = Symbol("judgment.timeouts");
/** Last resolved judge role chain, carried by the registry it was drawn from. */
const kRoleChain = Symbol("judgment.roleChain");
interface RegistryWithRejections extends ModelRegistry {
	[kRejections]?: Map<string, CandidateRejection>;
	[kRejectionListeners]?: Set<() => void>;
	[kTimeouts]?: Map<string, number>;
	[kRoleChain]?: JudgeRoleChains & { settings: Settings; revision: number; expiresAt: number };
}

/** One resolution of the judge role: its candidate pool, its full chain, and that chain's native candidates. */
interface JudgeRoleChains {
	pool: Model[];
	roleChain: RoleChainCandidate[];
	list: RoleChainCandidate[];
}

/**
 * Pricing-only {@link cachedJudgeRoleChain} estimate, reused for {@link CANDIDATE_TTL_MS}.
 * Settings changes resolve afresh; registry and credential changes wait out the
 * TTL only for estimates, never for dispatch or the live gate {@link hasNativeJudge}.
 */
function cachedJudgeRoleChain(settings: Settings, registry: RegistryWithRejections): JudgeRoleChains {
	const now = Date.now();
	const revision = settings.revision;
	const cached = registry[kRoleChain];
	if (cached && cached.settings === settings && cached.revision === revision && now < cached.expiresAt) {
		return cached;
	}
	const entry = { settings, revision, ...judgeRoleChains(settings, registry), expiresAt: now + CANDIDATE_TTL_MS };
	registry[kRoleChain] = entry;
	return entry;
}

/** The judge role's candidate pool, its resolved chain, and that chain's native candidates in configured order. */
function judgeRoleChains(settings: Settings, registry: ModelRegistry): JudgeRoleChains {
	const pool = roleCandidatePool("judge", settings, registry);
	const roleChain = resolveRoleChain("judge", settings, pool);
	return { pool, roleChain, list: nativeCandidates(roleChain) };
}

/** `lead` first as an explicit candidate, then `roleChain` without `lead`'s routed identity. */
function leadRoleChain(roleChain: RoleChainCandidate[], lead: Model): RoleChainCandidate[] {
	const identity = formatModelStringWithRouting(lead);
	return [
		{ model: lead, explicit: true },
		...roleChain.filter(candidate => formatModelStringWithRouting(candidate.model) !== identity),
	];
}

/** The native candidates of `chain`, in order. */
function nativeCandidates(chain: RoleChainCandidate[]): RoleChainCandidate[] {
	return chain.filter(candidate => isJudgmentApi(candidate.model.api));
}

/** Whether native `model` takes `images`: image support within its count cap. Size bounds never decide; {@link fitNativeImages} fits every image into them. */
function nativeTakesImages(model: Model, images: readonly ImageContent[]): boolean {
	const bounds = nativeJudgmentImageBounds(model);
	return bounds !== undefined && images.length <= (bounds.maxCount ?? images.length);
}

/** Whether `questions` include a box question, which only natives whose wire forwards them answer. */
function asksForBoxes(questions: Questions): boolean {
	for (const id in questions) if (questions[id].type === "box") return true;
	return false;
}

/** {@link FittedImage.content} of an image sent as is. */
const WHOLE_IMAGE: BoxEdges = { top: 0, bottom: 1, left: 0, right: 1 };

/**
 * `images` sized into `model`'s native judgment bounds, which the API enforces by rejecting rather than
 * resizing: an image within its even share of them is sent as is, any other goes through {@link fitImage}.
 * The share splits request-wide byte and patch caps so the fitted set also fits as a whole.
 */
async function fitNativeImages(model: Model, images: readonly ImageContent[]): Promise<FittedImage[]> {
	const bounds = nativeJudgmentImageBounds(model);
	if (!bounds) return images.map(image => ({ image, content: WHOLE_IMAGE }));
	const share: JudgmentImageInput = { ...bounds };
	if (bounds.maxTotalBytes !== undefined) {
		share.maxBytes = Math.min(bounds.maxBytes ?? Infinity, Math.floor(bounds.maxTotalBytes / images.length));
	}
	if (bounds.maxTotalPatches !== undefined) {
		share.maxTotalPatches = Math.floor(bounds.maxTotalPatches / images.length);
	}
	const fitted: FittedImage[] = [];
	// Sequential on purpose: each fit decodes and re-encodes a whole image.
	for (const image of images) {
		fitted.push(
			judgmentImagesWithin([image], share)
				? { image, content: WHOLE_IMAGE }
				: await fitImage(image, { ...share, maxPatches: share.maxTotalPatches }),
		);
	}
	return fitted;
}

/**
 * `result` with each box answer re-measured on the source image its question names: Jev measures the
 * image it was sent, and padding a fit shrinks the source to {@link FittedImage.content} of it. Answers
 * are copied, never mutated, since the answer cache may share them.
 */
function sourceBoxes<Q extends Questions>(
	questions: Q,
	result: JudgmentResult<Q>,
	fitted: readonly FittedImage[],
): JudgmentResult<Q> {
	let answers: Record<string, Answer> | undefined;
	for (const id in questions) {
		const question: Question = questions[id];
		const answer: Answer = result.answers[id];
		if (question.type !== "box" || question.image === undefined || answer.type !== "box") continue;
		answers ??= { ...result.answers };
		answers[id] = { ...answer, box: unfitBox(answer.box, fitted[question.image].content) };
	}
	// Only box answers change, and they stay box answers.
	return answers ? { ...result, answers: answers as JudgmentResult<Q>["answers"] } : result;
}

/** `box`, measured on a fitted canvas, measured on the source whose edges on it are `content`; edges in the padding clamp onto the source. */
function unfitBox(box: BoxEdges, content: BoxEdges): BoxEdges {
	const x = (edge: number) => Math.min(1, Math.max(0, (edge - content.left) / (content.right - content.left)));
	const y = (edge: number) => Math.min(1, Math.max(0, (edge - content.top) / (content.bottom - content.top)));
	return { top: y(box.top), bottom: y(box.bottom), left: x(box.left), right: x(box.right) };
}

/**
 * Whether the configured judge role has any eligible native candidate; `--no-judge` and `--offline` count
 * only `sessionModel`'s provider. Candidates under an active rejection ({@link nativeJudgeRejection}) are
 * skipped, as a judgment would skip them.
 */
export function hasNativeJudge(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	return allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel).some(
		candidate => activeRejection(registry, candidate) === undefined,
	);
}

interface GateRoleChain {
	registry: ModelRegistry;
	settingsRevision: number;
	usageOrder: readonly string[] | undefined;
	catalogRevision: object | undefined;
	rulesRevision: number;
	aliasRevision: number;
	pool: Model[];
	list: RoleChainCandidate[];
}

const kGateRoleChain = Symbol("judgment.gateRoleChain");
interface SettingsWithGateChain extends Settings {
	[kGateRoleChain]?: GateRoleChain;
}

/**
 * Native judge-role candidates in configured relative order, reused until their inputs change: the gate
 * follows changes immediately, independently of the judge runtime's reuse window.
 */
function judgeRoleChain(settings: SettingsWithGateChain, registry: ModelRegistry): RoleChainCandidate[] {
	const previous = settings[kGateRoleChain];
	const cached = previous?.registry === registry ? previous : undefined;
	const settingsRevision = settings.revision; // Includes role aliases, fallbacks and provider order.
	const catalogRevision = registry.availableCatalogRevision;
	const sameSnapshot = cached && catalogRevision !== undefined && cached.catalogRevision === catalogRevision;
	const pool = sameSnapshot ? cached.pool : roleCandidatePool("judge", settings, registry);
	// A lazy pool can change without a catalog revision (e.g. a credential-aware extension).
	// Composition can also register new selector aliases; read their revision after the pool.
	const rulesRevision = cascadeRulesRevision();
	const aliasRevision = collapsedVariantAliasRevision();
	const usageOrder = settings.getStorage()?.getModelUsageOrder();
	if (
		cached &&
		cached.settingsRevision === settingsRevision &&
		cached.rulesRevision === rulesRevision &&
		cached.aliasRevision === aliasRevision &&
		(cached.usageOrder === usageOrder ||
			(usageOrder &&
				cached.usageOrder?.length === usageOrder.length &&
				usageOrder.every((key, index) => key === cached.usageOrder?.[index]))) &&
		(sameSnapshot ||
			(pool.length === cached.pool.length && pool.every((model, index) => model === cached.pool[index])))
	) {
		// An unrelated provider or MRU write can leave the actual resolution inputs unchanged.
		cached.catalogRevision = catalogRevision;
		cached.usageOrder = usageOrder;
		return cached.list;
	}
	const list = nativeCandidates(resolveRoleChain("judge", settings, pool));
	settings[kGateRoleChain] = {
		registry,
		settingsRevision,
		catalogRevision,
		rulesRevision,
		aliasRevision,
		usageOrder,
		pool,
		list,
	};
	return list;
}

/** The candidate's rejection while it is still in force. */
function activeRejection(
	registry: RegistryWithRejections,
	candidate: RoleChainCandidate,
): CandidateRejection | undefined {
	const rejection = registry[kRejections]?.get(formatModelStringWithRouting(candidate.model));
	return rejection !== undefined && rejection.until > Date.now() ? rejection : undefined;
}

/** Native `judge` role candidates in attempt order: the chain every judgment caller dispatches through. */
export function judgeRoleModels(settings: Settings, registry: ModelRegistry): Model[] {
	return judgeRoleChain(settings, registry).map(candidate => candidate.model);
}

/**
 * Whether the `judge` role's first usable candidate takes images and answers box questions
 * (TypeSafe Jev 1.14+, OpenRouter Decisions). The act helpers send a screenshot only then.
 */
export function judgeAnswersBoxes(settings: Settings, registry: ModelRegistry, sessionModel?: Model): boolean {
	const primary = allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel).find(
		candidate => activeRejection(registry, candidate) === undefined,
	);
	return primary !== undefined && nativeJudgmentSupportsBoxes(primary.model);
}

/**
 * Whether a judge-gated feature set to `mode` is on: `on` and `off` decide, and `auto` follows
 * {@link hasNativeJudge}. Gates `find` (`find.enabled`) and the act helpers (`act.enabled`).
 */
export function judgeGateOpen(
	mode: "auto" | "on" | "off",
	settings: Settings,
	registry: ModelRegistry | undefined,
	sessionModel?: Model,
): boolean {
	if (mode !== "auto") return mode === "on";
	return registry !== undefined && hasNativeJudge(settings, registry, sessionModel);
}

/**
 * Why the `judge` role has no usable candidate left: every candidate is under an active rejection (the
 * native chain gets no session fallback), rendered as `<route> <reason>` for the first one. Undefined
 * when the chain is empty or any candidate still works.
 */
export function nativeJudgeRejection(
	settings: Settings,
	registry: ModelRegistry,
	sessionModel?: Model,
): string | undefined {
	// Skip resolving the role chain until some candidate was rejected.
	if (!(registry as RegistryWithRejections)[kRejections]?.size) return undefined;
	let first: string | undefined;
	for (const candidate of allowedJudgeCandidates(judgeRoleChain(settings, registry), settings, sessionModel)) {
		const rejection = activeRejection(registry, candidate);
		if (!rejection) return undefined;
		first ??= `${formatModelStringWithRouting(candidate.model)} ${rejection.reason}`;
	}
	return first;
}

/**
 * Call `listener` whenever a judge candidate drawn from `registry` is newly rejected, so judge-gated
 * tools (`find` under `find.enabled: auto`) can be withdrawn. Returns the unsubscribe function.
 */
export function onJudgeRejection(registry: ModelRegistry, listener: () => void): () => void {
	const listeners = ((registry as RegistryWithRejections)[kRejectionListeners] ??= new Set());
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Restrict auxiliary judgments to the active provider when requested; an unknown provider fails closed. */
function allowedJudgeCandidates(
	candidates: RoleChainCandidate[],
	settings: Settings,
	sessionModel?: Model,
): RoleChainCandidate[] {
	if (!cfgNoJudge.get(settings) && !cfgOffline.get(settings)) return candidates;
	const provider = sessionModel?.provider;
	return provider ? candidates.filter(candidate => candidate.model.provider === provider) : [];
}

/** Resolve a live judge-role chain. Dispatch resolves lazily; primary-model estimates reuse {@link CANDIDATE_TTL_MS}. With `deps.leadModel`, that native model is tried first. */
export function resolveJudge(deps: JudgeDeps): ChainJudge {
	return new ChainJudge(deps);
}

/** Rechecked at call time, including fallback, so a judge cannot outlive a privacy change. */
function assertJudgmentAllowed(settings: Settings, provider: string): void {
	if (provider === TYPESAFE_PROVIDER && !isTypeSafeProviderEnabled(settings))
		throw new AIError.ConfigurationError("TypeSafe provider is disabled");
	if (!resolveJudgmentEnabled(settings))
		throw new AIError.ConfigurationError("Judgments disabled by judgment.enabled");
	const privacy = resolvePrivacyMode(settings);
	if (privacy !== "full-context") {
		throw new AIError.ConfigurationError(`judgment privacy ${privacy} forbids native evaluation`);
	}
}
function guardJudge(deps: JudgeDeps, judge: Judge, provider: string, parent?: AbortSignal): Judge {
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		async judge(request, options) {
			assertJudgmentAllowed(deps.settings, provider);
			const signal =
				parent && options?.signal ? AbortSignal.any([parent, options.signal]) : (parent ?? options?.signal);
			const scope = createJudgmentPolicyScope(deps.settings, signal);
			try {
				const safeRequest = {
					...redactDecisionPayload({ state: request.state, questions: request.questions }).value,
					assets: request.assets,
					images: request.images,
				};
				const result = await untilAborted(scope.signal, () =>
					judge.judge(safeRequest, { ...options, signal: scope.signal }),
				);
				recordJudgmentModel(deps.settings, result);
				return result;
			} finally {
				scope.dispose();
			}
		},
	};
}

/** What a per-turn classifier needs to judge on its session's behalf through {@link judgeNatively}. */
export interface NativeJudgmentDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionModel?: Model;
	sessionId?: string;
	/** Bifrost correlation for the session the classifier judges on behalf of. */
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	signal?: AbortSignal;
	onUsage?: (usage: JudgmentUsage) => void;
	telemetry?: AgentTelemetryConfig;
}

/**
 * Answers `request` on the native backend the `judge` role resolves to, for per-turn classifiers
 * (auto-prewalk, auto-parallel) whose thresholds assume calibrated probabilities. Answers are shared
 * across the session tree through {@link sharedJudgmentCache}; usage is labelled `purpose`.
 * @throws when the judge role has no usable native candidate, after `timeoutMs`, on abort, or when the
 * provider fails.
 */
export async function judgeNatively<Q extends Questions>(
	purpose: string,
	request: JudgmentRequest<Q>,
	deps: NativeJudgmentDeps,
	timeoutMs: number,
): Promise<JudgmentResult<Q>> {
	const judge = resolveJudge({
		settings: deps.settings,
		registry: deps.registry,
		sessionModel: deps.sessionModel,
		sessionId: deps.sessionId,
		inferenceSession: deps.inferenceSession,
		purpose,
		onUsage: deps.onUsage,
		telemetry: deps.telemetry,
		cache: sharedJudgmentCache(),
	});
	const timeout = AbortSignal.timeout(timeoutMs);
	const options = { signal: deps.signal ? AbortSignal.any([deps.signal, timeout]) : timeout };
	return judge.withSystemOneCandidate(candidate => candidate.judge(request, options), options);
}

/**
 * Guarded native judgment facade for the live `judge` role chain.
 * Candidate-specific calls retain the same credential, failure, timeout, and
 * abort semantics as ordinary `judge()`.
 */

export class ChainJudge implements Judge {
	readonly label = "judge role chain";
	readonly #deps: JudgeDeps;
	readonly #telemetry: AgentTelemetry | undefined;
	/** `deps.leadModel` resolved against one role chain resolution, reused while that resolution is. */
	#lead: { source: JudgeRoleChains; list: RoleChainCandidate[] } | undefined;
	#leadWarned = false;
	/** Without a session id, cooldowns belong to this judge, not every anonymous caller of the registry. */
	#anonymousTimeouts: Map<string, number> | undefined;

	constructor(deps: JudgeDeps) {
		this.#deps = deps;
		this.#telemetry = resolveTelemetry(deps.telemetry, deps.sessionId);
	}

	async judge<Q extends Questions>(
		request: JudgmentRequest<Q>,
		options: JudgeOptions = {},
	): Promise<JudgmentResult<Q>> {
		const requestImages = request.images ?? [];
		// Malformed input is the caller's error, not a candidate failure.
		for (const [index, image] of requestImages.entries()) {
			if (!isEmbeddedImageContent(image)) {
				throw new AIError.JudgmentRequestError(
					`judgment: images[${index}] must contain non-empty base64 data and an image MIME type`,
				);
			}
		}
		checkBoxQuestions(request);
		validateJudgmentRequest(request);
		// Candidates handed the request: one that failed before the one that answered may have reached its provider.
		let attempts = 0;
		const judged = await this.#withPolicyScope<JudgmentResult<Q>, FittedImage[]>(
			async (candidateJudge, _kind, _model, fitted) => {
				attempts++;
				if (!fitted) return candidateJudge.judge(request, options);
				const result = await candidateJudge.judge({ ...request, images: fitted.map(fit => fit.image) }, options);
				return sourceBoxes(request.questions, result, fitted);
			},
			options,
			request,
			requestImages.length === 0 ? undefined : model => fitNativeImages(model, requestImages),
		);
		if (attempts === 1 || !judged.cached) return judged;
		const { cached: _cached, ...sent } = judged;
		return sent;
	}

	/**
	 * Model of the first judge-role candidate, i.e. the one a judgment routes to
	 * when it is credentialed and healthy. Used to price work before running it;
	 * undefined when no candidate resolves.
	 */
	primaryModel(): Model | undefined {
		return this.#withLead(cachedJudgeRoleChain(this.#deps.settings, this.#deps.registry))[0]?.model;
	}

	async withSystemOneCandidate<T>(
		run: (judge: Judge, kind: "native", model: Model) => Promise<T>,
		options: CandidateOptions = {},
		request?: JudgmentRequest,
	): Promise<T> {
		return this.#withPolicyScope(run, options, request);
	}

	async #withPolicyScope<T, P>(
		run: (judge: Judge, kind: "native", model: Model, prepared: P | undefined) => Promise<T>,
		options: CandidateOptions,
		request?: JudgmentRequest,
		prepare?: (model: Model) => Promise<P>,
	): Promise<T> {
		const scope = createJudgmentPolicyScope(this.#deps.settings, options.signal);
		try {
			return await this.#runCandidates(run, { ...options, signal: scope.signal }, request, prepare);
		} finally {
			scope.dispose();
		}
	}

	async #runCandidates<T, P>(
		run: (judge: Judge, kind: "native", model: Model, prepared: P | undefined) => Promise<T>,
		options: CandidateOptions,
		request?: JudgmentRequest,
		prepare?: (model: Model) => Promise<P>,
	): Promise<T> {
		const images = request?.images ?? [];
		const requiresImages = images.length > 0;
		const requiresBoxes = request !== undefined && asksForBoxes(request.questions);
		const signal = options.signal;
		const configuredTimeout = readTrustedGlobalSetting(this.#deps.settings, cfgJudgmentAttemptTimeoutMs);
		if (typeof configuredTimeout !== "number" || !Number.isSafeInteger(configuredTimeout) || configuredTimeout <= 0) {
			throw new AIError.ConfigurationError("judgment.attemptTimeoutMs must be a positive safe integer");
		}
		const timeoutMs = Math.min(configuredTimeout, options.timeoutMs ?? configuredTimeout);
		if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
			throw new AIError.ConfigurationError("Native judgment timeout must be a positive safe integer");
		}
		const hedgeAfterMs = readTrustedGlobalSetting(this.#deps.settings, cfgJudgmentHedgeAfterMs);
		if (typeof hedgeAfterMs !== "number" || !Number.isSafeInteger(hedgeAfterMs) || hedgeAfterMs < 0) {
			throw new AIError.ConfigurationError("judgment.hedgeAfterMs must be a non-negative safe integer");
		}
		warnIfHedgeShadowed(hedgeAfterMs, configuredTimeout);
		let lastFailure: string | undefined;
		let lastUnavailable: string | undefined;
		let lastCandidateError: unknown;
		let compatibleCandidate = false;
		let unsupportedCandidate = false;
		const candidates = this.#withLead(judgeRoleChains(this.#deps.settings, this.#deps.registry)).filter(
			candidate =>
				(!requiresBoxes || nativeJudgmentSupportsBoxes(candidate.model)) &&
				(!requiresImages || nativeTakesImages(candidate.model, images)),
		);
		const rejections = this.#rejections();
		const timeouts = this.#timeouts();
		// A slow judge only gives way to a fallback the user configured: the per-attempt deadline and the
		// timed-out-route skip apply while an explicit candidate remains, and a timeout never hands the work
		// to an implicit (priority-default or session) candidate.
		const lastExplicitIndex = candidates.findLastIndex(candidate => candidate.explicit);
		let timedOutBefore = false;
		const timeoutKeyOf = (identity: string) => `${this.#deps.sessionId ?? ""}\0${identity}`;

		/**
		 * Whether candidate `index` may be tried now; records why not. Throws a policy refusal that ends
		 * the judgment.
		 */
		const available = (index: number): boolean => {
			const candidate = candidates[index]!;
			const deps = this.#deps;
			const model = candidate.model;
			try {
				assertJudgmentAllowed(deps.settings, model.provider);
			} catch (error) {
				if (
					!(error instanceof AIError.ConfigurationError) ||
					!resolveJudgmentEnabled(deps.settings) ||
					resolvePrivacyMode(deps.settings) === "no-network"
				)
					throw error;
				lastUnavailable = error.message;
				return false;
			}
			if (cfgDisabledProviders.get(deps.settings).includes(model.provider)) {
				lastUnavailable = `judgment provider ${model.provider} is disabled`;
				return false;
			}
			if (timedOutBefore && !candidate.explicit) return false;
			const identity = formatModelStringWithRouting(model);
			const rejection = rejections.get(identity);
			if (rejection !== undefined) {
				if (rejection.until > Date.now()) {
					lastUnavailable = `${identity} ${rejection.reason} recently`;
					return false;
				}
				rejections.delete(identity);
			}
			if (index < lastExplicitIndex && (timeouts.get(timeoutKeyOf(identity)) ?? 0) > Date.now()) {
				lastUnavailable = `${identity} timed out recently`;
				timedOutBefore = true;
				return false;
			}
			return true;
		};

		/**
		 * One candidate attempt: its answer, or `undefined` when it was unavailable, failed, or was cancelled
		 * through `cancel` after losing a hedge race. Throws only what ends the judgment.
		 */
		const attempt = async (index: number, cancel?: AbortController): Promise<{ value: T } | undefined> => {
			const candidate = candidates[index]!;
			const model = candidate.model;
			const identity = formatModelStringWithRouting(model);
			const configuredFallbackRemains = index < lastExplicitIndex;
			const base = cancel ? (signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal) : signal;
			let timeout: AbortSignal | undefined;
			try {
				// Local image fitting follows only the caller/policy deadline: its
				// latency says nothing about the health of a provider route.
				const prepared = prepare ? await untilAborted(base, () => prepare(model)) : undefined;
				base?.throwIfAborted();
				timeout = configuredFallbackRemains ? AbortSignal.timeout(timeoutMs) : undefined;
				const candidateSignal = timeout ? (base ? AbortSignal.any([base, timeout]) : timeout) : base;
				const selectedJudge = await untilAborted(candidateSignal, () =>
					this.#createJudge(candidate, candidateSignal, {
						...options,
						timeoutMs: configuredFallbackRemains || options.timeoutMs !== undefined ? timeoutMs : undefined,
					}),
				);
				if (!selectedJudge) {
					lastUnavailable = `no API key for ${model.provider}/${model.id}`;
					return undefined;
				}
				if (requiresImages && selectedJudge.supportsImages !== true) {
					unsupportedCandidate = true;
					lastUnavailable = `${identity} does not support image inputs`;
					return undefined;
				}
				compatibleCandidate = true;
				const guarded = guardJudge(this.#deps, selectedJudge, model.provider, candidateSignal);
				return { value: await untilAborted(candidateSignal, () => run(guarded, "native", model, prepared)) };
			} catch (error) {
				if (signal?.aborted) {
					throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
				}
				// Lost a hedge race: the other attempt answered, so this one is no evidence about the route.
				if (cancel?.signal.aborted) return undefined;
				// The request itself is invalid: every candidate would reject it the same way.
				if (error instanceof AIError.JudgmentRequestError) throw error;
				lastCandidateError = error;
				const timedOut =
					timeout !== undefined && (timeout.aborted || (error instanceof Error && error.name === "TimeoutError"));
				if (!timedOut && !configuredFallbackRemains && isAbortOrTimeout(error)) throw error;
				const rejected = rejectionOf(error, candidate.model);
				if (rejected) {
					const fresh = !rejections.has(identity);
					rejections.set(identity, { until: Date.now() + rejected.cooldownMs, reason: rejected.reason });
					if (fresh) this.#notifyRejection();
				}
				if (timedOut) {
					// A route can recur under several sessions; retain only a bounded,
					// recent set rather than growing with the lifetime of the registry.
					const timeoutKey = timeoutKeyOf(identity);
					timeouts.delete(timeoutKey);
					if (timeouts.size >= MAX_TIMEOUT_COOLDOWNS) {
						const oldest = timeouts.keys().next().value;
						if (oldest !== undefined) timeouts.delete(oldest);
					}
					timeouts.set(timeoutKey, Date.now() + CANDIDATE_TIMEOUT_COOLDOWN_MS);
					timedOutBefore = true;
				}
				lastFailure = error instanceof Error ? error.message : String(error);
				logger.warn("judgment candidate failed", {
					candidate: identity,
					status: AIError.status(error),
					error: lastFailure,
					skippedForMs: rejected
						? Number.isFinite(rejected.cooldownMs)
							? rejected.cooldownMs
							: "session"
						: timedOut
							? CANDIDATE_TIMEOUT_COOLDOWN_MS
							: undefined,
				});
				return undefined;
			}
		};

		let next = 0;
		/**
		 * The next candidate to try alongside a pending one, consumed from the sequential order: the next
		 * available candidate, only when it is an explicitly configured judge the cost gate admits.
		 */
		const takeHedge = (): number | undefined => {
			if (signal?.aborted) return undefined;
			try {
				while (next < candidates.length && !available(next)) next++;
			} catch {
				// A policy refusal: the sequential loop reaches this candidate again and lets it end the judgment.
				return undefined;
			}
			if (!candidates[next]?.explicit) return undefined;
			try {
				this.#deps.costGate?.admit();
			} catch {
				// The sequential loop reaches this candidate again and lets the refusal end the judgment.
				return undefined;
			}
			return next++;
		};

		while (next < candidates.length) {
			if (signal?.aborted) {
				throw signal.reason instanceof Error ? signal.reason : new AIError.AbortError("judgment aborted");
			}
			const index = next++;
			if (!available(index)) continue;
			// Outside the candidate's failure handling: a refusal ends the judgment.
			this.#deps.costGate?.admit();
			const outcome =
				hedgeAfterMs > 0 ? await this.#hedged(hedgeAfterMs, attempt, index, takeHedge) : await attempt(index);
			if (outcome) return outcome.value;
		}
		if (requiresImages && !compatibleCandidate && unsupportedCandidate) {
			throw new Error("judgment: no compatible judge candidate supports images");
		}
		if (candidates.length === 0) {
			if (request && asksForBoxes(request.questions)) {
				throw new Error("judgment: no judge candidate answers box questions");
			}
			if (requiresImages) throw new Error("judgment: no compatible judge candidate supports images");
			throw new Error("judgment: no judge model available");
		}
		if (lastCandidateError !== undefined) throw lastCandidateError;
		throw new Error(`judgment: every judge candidate failed: ${lastFailure ?? lastUnavailable ?? "unknown error"}`, {
			cause: lastCandidateError,
		});
	}

	/**
	 * Attempt candidate `index`; if it has not settled after `hedgeAfterMs`, start the candidate `takeHedge`
	 * yields beside it. The first answer wins and the other attempt is aborted; when one fails, the other is
	 * awaited. `undefined` when every started attempt failed.
	 */
	async #hedged<T>(
		hedgeAfterMs: number,
		attempt: (index: number, cancel?: AbortController) => Promise<{ value: T } | undefined>,
		index: number,
		takeHedge: () => number | undefined,
	): Promise<{ value: T } | undefined> {
		const primaryCancel = new AbortController();
		const primary = attempt(index, primaryCancel);
		const due = Promise.withResolvers<"hedge">();
		const timer = setTimeout(() => due.resolve("hedge"), hedgeAfterMs);
		let first: { value: T } | undefined | "hedge";
		try {
			first = await Promise.race([primary, due.promise]);
		} finally {
			clearTimeout(timer);
		}
		if (first !== "hedge") return first;
		const hedgeIndex = takeHedge();
		if (hedgeIndex === undefined) return primary;
		const hedgeCancel = new AbortController();
		const backup = attempt(hedgeIndex, hedgeCancel);
		const attempts = [primary, backup] as const;
		const cancels = [primaryCancel, hedgeCancel] as const;
		// The losing attempt settles after this returns; its outcome is no longer observed.
		for (const pending of attempts) pending.catch(() => {});
		try {
			const settled = await Promise.race(attempts.map((pending, i) => pending.then(outcome => ({ outcome, i }))));
			const other = 1 - settled.i;
			if (!settled.outcome) return await attempts[other];
			cancels[other].abort();
			return settled.outcome;
		} catch (error) {
			for (const cancel of cancels) cancel.abort();
			throw error;
		}
	}

	/** Attribute one attempt: the ledger unless answered wholly from cache, and one telemetry span. */
	#report(attempt: JudgmentAttempt): void {
		const { startedAt, questions, cachedQuestions, ...rest } = attempt;
		const usage: JudgmentUsage = { purpose: this.#deps.purpose, ...rest };
		if (questions === undefined || cachedQuestions !== questions) {
			this.#deps.costGate?.record(usage.usage.cost.total);
			this.#deps.onUsage?.(usage);
		}
		recordJudgmentTelemetry(this.#telemetry, {
			provider: usage.provider,
			model: usage.model,
			responseModel: usage.responseModel,
			purpose: usage.purpose,
			usage: usage.usage,
			stopReason: usage.stopReason,
			errorMessage: usage.errorMessage,
			startTime: startedAt,
			questions,
			cachedQuestions,
		}).catch(error => logger.warn("judgment telemetry failed", { error: String(error) }));
	}

	#rejections(): Map<string, CandidateRejection> {
		const registry: RegistryWithRejections = this.#deps.registry;
		return (registry[kRejections] ??= new Map());
	}

	#notifyRejection(): void {
		const registry: RegistryWithRejections = this.#deps.registry;
		for (const listener of registry[kRejectionListeners] ?? []) {
			try {
				listener();
			} catch (error) {
				logger.warn("judgment rejection listener failed", { error: String(error) });
			}
		}
	}

	#timeouts(): Map<string, number> {
		const registry: RegistryWithRejections = this.#deps.registry;
		const timeouts =
			this.#deps.sessionId === undefined
				? (this.#anonymousTimeouts ??= new Map())
				: (registry[kTimeouts] ??= new Map());
		const now = Date.now();
		for (const [identity, expiresAt] of timeouts) {
			if (expiresAt <= now) timeouts.delete(identity);
		}
		return timeouts;
	}

	/**
	 * Native candidates of `chains` in attempt order: `deps.leadModel` first when it names a native judge
	 * in the role's candidate pool, then the role chain without duplicates. A selector that names no
	 * native candidate is logged once and ignored.
	 */
	#withLead(chains: JudgeRoleChains): RoleChainCandidate[] {
		const { settings, leadModel, purpose, sessionModel } = this.#deps;
		const selector = leadModel?.trim();
		if (!selector) return allowedJudgeCandidates(chains.list, settings, sessionModel);
		if (this.#lead?.source === chains) return allowedJudgeCandidates(this.#lead.list, settings, sessionModel);
		const resolved = resolveModelRoleValue(selector, chains.pool, { settings });
		const lead = resolved.model && isJudgmentApi(resolved.model.api) ? resolved.model : undefined;
		if (!lead && !this.#leadWarned) {
			this.#leadWarned = true;
			logger.warn("judgment lead model matched no native judge candidate; using the judge role chain", {
				leadModel: selector,
				purpose,
				warning: resolved.warning,
			});
		}
		const list = lead ? nativeCandidates(leadRoleChain(chains.roleChain, lead)) : chains.list;
		this.#lead = { source: chains, list };
		return allowedJudgeCandidates(list, settings, sessionModel);
	}

	/** Native route order, with `deps.leadModel` first, without session/chat fallbacks, for pre-call cache identity. */
	getSystemOneModels(): readonly Model[] {
		return this.#withLead(judgeRoleChains(this.#deps.settings, this.#deps.registry)).map(
			candidate => candidate.model,
		);
	}

	getSystemOneModel(): Model | undefined {
		return this.#withLead(judgeRoleChains(this.#deps.settings, this.#deps.registry))[0]?.model;
	}

	async #createJudge(
		candidate: RoleChainCandidate,
		signal: AbortSignal | undefined,
		options: Pick<
			NativeJudgeOptions,
			"fetch" | "timeoutMs" | "requireResponseModel" | "maxAttempts" | "onAttempt" | "maxResponseBytes"
		> = {},
	): Promise<Judge | undefined> {
		const model = candidate.model;
		if (!(await this.#deps.registry.getApiKey(model, this.#deps.sessionId, { signal }))) return undefined;
		const apiKey = this.#deps.registry.resolver(model, this.#deps.sessionId);
		const headers = await this.#deps.registry.resolveModelHeaders(model, signal);
		const inferenceSession = await untilAborted(signal, () => Promise.resolve(this.#deps.inferenceSession));
		const judge = createNativeJudge(model, {
			apiKey,
			headers,
			sessionId: this.#deps.sessionId,
			inferenceSession,
			requestPurpose: this.#deps.purpose,
			fetch: options.fetch,
			timeoutMs: options.timeoutMs,
			requireResponseModel: options.requireResponseModel,
			maxAttempts: options.maxAttempts,
			maxResponseBytes: options.maxResponseBytes,
			onAttempt: options.onAttempt,
		});
		const registry = this.#deps.registry;
		return nativeJudge(
			judge,
			model,
			headers,
			this.#deps.cache,
			attempt => this.#report(attempt),
			route => servedCatalogModel(registry, model, route),
		);
	}
}

/**
 * The priced catalog model behind a gateway-reported route: the gateway-qualified id under the requested
 * model's provider (`<gateway>/<provider>/<model>`), then the plain upstream `<provider>/<model>`.
 * Entries without known pricing are skipped (zero rates count only when the catalog declares them, e.g. a
 * free tier); `undefined` when none is priced.
 */
function servedCatalogModel(registry: ModelRegistry, requested: Model, route: JudgmentGatewayRoute): Model | undefined {
	const qualified = `${route.provider}/${route.model}`;
	const references: [string, string][] = [
		[requested.provider, qualified],
		[route.provider, route.model],
	];
	for (const [provider, id] of references) {
		const served = registry.find(provider, id);
		if (!served) continue;
		const pricing = getModelPricingStatus(served);
		if (pricing !== "unknown" && pricing !== "variable") return served;
	}
	return undefined;
}

/** `answers` reduced to the headline values a `model_usage` entry journals. */
function journaledAnswers(answers: Readonly<Record<string, Answer>>): Record<string, JudgmentRecordAnswer> {
	const journaled: Record<string, JudgmentRecordAnswer> = idMap();
	for (const id in answers) {
		const answer = answers[id];
		switch (answer.type) {
			case "noul":
				journaled[id] = answer.noul;
				break;
			case "choice":
				journaled[id] = [answer.choice, answer.confidence];
				break;
			case "score":
				journaled[id] = [answer.score, answer.confidence];
				break;
			case "box":
				journaled[id] = [answer.box.top, answer.box.bottom, answer.box.left, answer.box.right, answer.confidence];
				break;
		}
	}
	return journaled;
}

/**
 * Native judgment backend. Questions already answered about the same state
 * under this model come from `cache`; only the rest reach the provider (none
 * when every answer is cached). Each call reports exactly one attempt — failed
 * requests included so the ledger shows why a judgment errored — carrying the
 * state's identity and the answers the provider produced. Most judgment
 * APIs report tokens only, so a response without a billed amount is priced from
 * the catalog model — the served one when a gateway reports routing to another
 * model the catalog prices, else the requested one; a route that bills
 * (OpenRouter) keeps its reported cost. An answer a gateway routed to another
 * model is never cached. Attempts and results carry the catalog id, not the
 * wire id the judge sends.
 */
function nativeJudge(
	judge: NativeJudge,
	model: Model,
	headers: Record<string, string> | undefined,
	cache: JudgmentCache | undefined,
	report: (attempt: JudgmentAttempt) => void,
	servedModel: (route: JudgmentGatewayRoute) => Model | undefined,
): Judge {
	const expectedModel = judgmentResponseModelId(model);
	// A rolling alias (jev-latest, drex-latest) resolves to a concrete producer per call, and
	// nothing reveals which one before the provider answers: no resolution is pinned or cached,
	// and a resolution seen earlier goes stale the moment the alias moves, so serving its answers
	// would pass an older version off as "latest". Rolling-alias answers are therefore recorded,
	// filed under the verified concrete producer (`<route>@jev-1.13.0`, never the alias), but never
	// looked up.
	const rollingAlias = [model.requestModelId ?? model.id, expectedModel].some(identity =>
		isTypeSafeModelAlias(identity.replace(/^~?typesafe\//, "")),
	);
	const cacheModel = `${model.provider}/${model.id}`;
	const cacheIdentity = cache
		? new Bun.CryptoHasher("sha256")
				.update(
					stableStringifyJson({
						api: model.api,
						baseUrl: model.baseUrl,
						wire: model.requestModelId ?? model.id,
						expected: expectedModel,
						headers: headers ? Object.entries(headers) : undefined,
					}),
				)
				.digest("hex")
		: "";
	return {
		label: judge.label,
		...(judge.supportsImages === undefined ? {} : { supportsImages: judge.supportsImages }),
		async judge<Q extends Questions>(
			request: JudgmentRequest<Q>,
			options?: NativeJudgeCallOptions,
		): Promise<JudgmentResult<Q>> {
			const startedAt = Date.now();
			validateJudgmentRequest(request);
			// Separate native-call assets are not part of the canonical cache request.
			const useCache = Object.keys(options?.imageAssets ?? {}).length === 0;
			const cacheRoute =
				cache && useCache && options?.headers
					? `${cacheIdentity}|options=${new Bun.CryptoHasher("sha256")
							.update(stableStringifyJson(Object.entries(options.headers)))
							.digest("hex")}`
					: cacheIdentity;
			const cacheRequest =
				request.images === undefined
					? request
					: {
							...request,
							images: request.images.map(image => ({
								...image,
								detail: judge.effectiveImageDetail(image.detail),
							})),
						};
			let cached = useCache
				? rollingAlias
					? cache?.entry(cacheRequest, cacheRoute)
					: cache?.lookup(cacheModel, cacheRequest, cacheRoute)
				: undefined;
			if (cached?.responseModel && !typeSafeModelMatches(expectedModel, cached.responseModel)) {
				cached = { ...cached, answers: idMap(), responseModel: undefined };
			}
			const known = cached?.answers ?? idMap<Answer>();
			const pending: Questions = idMap();
			let questions = 0;
			let pendingCount = 0;
			for (const id in request.questions) {
				questions++;
				if (known[id] !== undefined) continue;
				pending[id] = request.questions[id];
				pendingCount++;
			}
			const attempt = {
				role: "judge",
				api: judge.api,
				provider: judge.provider,
				model: model.id,
				startedAt,
				questions,
				cachedQuestions: questions - pendingCount,
			};
			// Journaled with the attempt's usage; a failed request has no answers to add.
			const judgment: JudgmentRecord = {
				state: cached?.stateId ?? judgmentStateId(cacheRequest),
				answers: {},
				...(pendingCount < questions ? { cached: questions - pendingCount } : {}),
			};
			let fresh: JudgmentResult | undefined;
			// Provider round trip only; a judgment answered wholly from the cache sends nothing.
			let duration = 0;
			if (pendingCount > 0 || questions === 0) {
				let partial = tokenUsage(0, 0);
				const gatewayRequestIds: string[] = [];
				const sentAt = Date.now();
				try {
					fresh = await judge.judge(
						{ ...request, questions: pending, assets: judgmentAssetsFor(request, pending) },
						{
							...options,
							// TypeSafe reports tokens only: each unbilled request is priced at the model its own
							// route reports (else this one) before a split judgment sums them; a billed route
							// (OpenRouter) keeps its cost.
							priceUsage: (usage, route) => calculateCost((route && servedModel(route)) ?? model, usage),
							onGatewayRequestId: requestId => {
								gatewayRequestIds.push(requestId);
								options?.onGatewayRequestId?.(requestId);
							},
							onPartialUsage: usage => {
								partial = usage;
								options?.onPartialUsage?.(usage);
							},
						},
					);
				} catch (error) {
					report({
						...attempt,
						usage: partial,
						stopReason: isAbortOrTimeout(error) ? "aborted" : "error",
						errorMessage: error instanceof Error ? error.message : String(error),
						...(gatewayRequestIds.length
							? { gatewayRequestId: gatewayRequestIds.at(-1), gatewayRequestIds }
							: {}),
						duration: Date.now() - sentAt,
						judgment,
					});
					throw error;
				}
				duration = Date.now() - sentAt;
				// A gateway-substituted answer came from whatever the route chose this time; never cache it.
				if (cache && cached && fresh.gatewayRoute === undefined) {
					if (!rollingAlias) cache.record(cacheModel, cached, pending, fresh);
					// NativeJudge verified `fresh.model` against the alias family; an alias echoed back
					// names no producer and is never a key.
					else if (
						typeSafeModelMatches(expectedModel, fresh.model) &&
						!isTypeSafeModelAlias(fresh.model.replace(/^~?typesafe\//, ""))
					)
						cache.record(`${cacheModel}@${fresh.model}`, cached, pending, fresh);
				}
			}
			const answeredModel = fresh?.model ?? cached?.responseModel ?? judge.expectedModel;
			const usage = fresh?.usage ?? tokenUsage(0, 0);
			// Usage keeps the requested catalog id, as a failed attempt records it;
			// the model that answered rides in `responseModel`.
			report({
				...attempt,
				usage,
				stopReason: "stop",
				responseModel: answeredModel,
				gatewayRequestId: fresh?.gatewayRequestId,
				gatewayRequestIds: fresh?.gatewayRequestIds,
				duration,
				judgment: fresh ? { ...judgment, answers: journaledAnswers(fresh.answers) } : judgment,
			});
			const answers: Record<string, Answer> = idMap();
			for (const id in request.questions) {
				const answer = known[id] ?? fresh?.answers[id];
				if (answer) answers[id] = answer;
			}
			const result: JudgmentResult<Q> = {
				api: judge.api,
				provider: judge.provider,
				model: answeredModel,
				requestedModel: fresh?.requestedModel ?? judge.model,
				// Every id was answered by the cache or by `fresh`, which NativeJudge validated per question type.
				answers: answers as JudgmentResult<Q>["answers"],
				usage,
				...(fresh === undefined && questions > 0 ? { cached: true } : {}),
			};
			result.confidenceKind = Object.values(request.questions).some(question => question.type === "box")
				? "native"
				: (fresh?.confidenceKind ?? "distribution");
			if (fresh?.billedCostUsd !== undefined) result.billedCostUsd = fresh.billedCostUsd;
			if (fresh?.gatewayRequestId !== undefined) {
				result.gatewayRequestId = fresh.gatewayRequestId;
				result.gatewayRequestIds = fresh.gatewayRequestIds;
			}
			if (fresh?.gatewayRoute !== undefined) result.gatewayRoute = fresh.gatewayRoute;
			return result;
		},
	};
}

/** Why a candidate is skipped until {@link CandidateRejection.until}; rendered as `<identity> <reason> recently`. */
interface CandidateRejection {
	until: number;
	reason: string;
}

/** The `[hedgeAfterMs, attemptTimeoutMs]` pair last warned about by {@link warnIfHedgeShadowed}. */
let shadowedHedgeWarned: string | undefined;

/**
 * Warn once per setting pair when `judgment.hedgeAfterMs` is at or past `judgment.attemptTimeoutMs`: the deadline
 * cancels a pending native candidate before the hedge delay elapses, so hedging never starts and the chain falls
 * through sequentially instead.
 */
export function warnIfHedgeShadowed(hedgeAfterMs: number, attemptTimeoutMs: number): void {
	if (hedgeAfterMs <= 0 || hedgeAfterMs < attemptTimeoutMs) return;
	const pair = `${hedgeAfterMs}/${attemptTimeoutMs}`;
	if (shadowedHedgeWarned === pair) return;
	shadowedHedgeWarned = pair;
	logger.warn(
		"judgment.hedgeAfterMs is not below judgment.attemptTimeoutMs; native judge candidates time out before they can be hedged",
		{
			hedgeAfterMs,
			attemptTimeoutMs,
		},
	);
}

/**
 * A rejection the route keeps answering until something changes out of band, with how long to skip the
 * candidate: a credential or billing rejection of the account and a regional block (451) for the rest of
 * the process; a 404 (or a 400 naming `model` as unserved, {@link deniesServingModel}) for a model the
 * route does not serve, or a gateway 502 saying every upstream key for the model failed, for
 * {@link CANDIDATE_REJECTION_COOLDOWN_MS}. Else `undefined`.
 */
function rejectionOf(error: unknown, model: Model): { reason: string; cooldownMs: number } | undefined {
	if (isGatewayCredentialsExhausted(error)) {
		return { reason: "had no usable gateway credentials", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
	}
	const status = AIError.status(error);
	switch (status) {
		case 400:
			return deniesServingModel(error, model)
				? { reason: "did not serve the model (400)", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS }
				: undefined;
		case 401:
		case 402:
		case 403:
			return { reason: `rejected the account (${status})`, cooldownMs: Number.POSITIVE_INFINITY };
		case 451:
			return { reason: "is unavailable in this region (451)", cooldownMs: Number.POSITIVE_INFINITY };
		case 404:
			return { reason: "did not serve the model", cooldownMs: CANDIDATE_REJECTION_COOLDOWN_MS };
		default:
			return undefined;
	}
}

/** Wording a route uses for a model it does not serve at all, as opposed to one request it refuses. */
const MODEL_NOT_SERVED_PATTERN =
	/\bis not a (?:valid |supported )?model\b|\bmodel\b[^\n]{0,80}?\bnot found\b|\bdoes not exist\b|\b(?:unknown|invalid|unsupported) model\b|\bno such model\b|\bmodel_not_found\b/i;

/**
 * Whether a 400 says the route does not serve `model`: not-served wording that also names the model's
 * wire id, whole, or with leading routing segments dropped (gateways echo `acct/v_model/x` as `v_model/x`).
 * Provider-controlled text naming another model never skips this one.
 */
function deniesServingModel(error: unknown, model: Model): boolean {
	// The fork's native judge keeps the status line as its message and carries the body's message as `detail`.
	const detail =
		error instanceof Error && "detail" in error && typeof error.detail === "string" ? `\n${error.detail}` : "";
	const message = `${error instanceof Error ? error.message : String(error)}${detail}`;
	if (!MODEL_NOT_SERVED_PATTERN.test(message)) return false;
	const wire = model.requestModelId ?? model.id;
	const ids = [wire];
	for (let slash = wire.indexOf("/"); slash >= 0; slash = wire.indexOf("/", slash + 1))
		ids.push(wire.slice(slash + 1));
	// Whole ids only: `jev-1` must not match `jev-1.14`, though a sentence may end right after one.
	const named = new RegExp(
		`(?<![\\w.:@/-])(?:${ids.map(id => RegExp.escape(id)).join("|")})(?![\\w:@/-]|\\.[\\w])`,
		"i",
	);
	return named.test(message);
}

function isAbortOrTimeout(error: unknown): boolean {
	if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return true;
	return AIError.is(AIError.classify(error), AIError.Flag.Abort);
}
