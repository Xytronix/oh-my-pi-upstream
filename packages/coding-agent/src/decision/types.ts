/**
 * Decision-layer contracts (report §5.4, §5.4.1).
 *
 * Every type a caller, a backend or a test needs lives here. Native judgment
 * content and image types are shared with the transport; policy authority
 * remains independent of the provider.
 *
 * The wire shape is `{state, model, questions}` where `questions` is an object
 * keyed by our question name. Question *names* and option *labels* are keys on
 * the wire, so labels are treated as opaque identifiers: they must be unique
 * per question and no decision may depend on the model reading them.
 */

import type {
	BoxEdges,
	InferenceSessionContext,
	JudgmentContent,
	JudgmentGatewayRoute,
	JudgmentImageAsset,
} from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../config/model-registry";
import type { JudgeDeps } from "../judgment";
import type { DecisionLogSink } from "./log";

/** Bumped whenever the request/response shape changes. Part of every cache key. */
export const DECISION_CONTRACT_VERSION = 1;

/** The decision features. `manual` covers the eval helpers and the agent-facing tool. */
export const DECISION_FEATURES = [
	"skills",
	"tools",
	"turnTriage",
	"subagentRouting",
	"advisorScreen",
	"ruleReview",
	"workloadBranch",
	"rerank",
	"contextSelect",
	"toolResultTriage",
	"verification",
	"closedSet",
	"injectionScreen",
	"steerRouting",
	"manual",
] as const;

export type DecisionFeature = (typeof DECISION_FEATURES)[number];

/** Per-feature activation mode. `off` is the shipped default for every feature. */
export const DECISION_MODES = ["off", "shadow", "suggest", "automatic"] as const;
export type DecisionMode = (typeof DECISION_MODES)[number];

/** Backend ids. `inherit` is a settings-only value and never reaches a backend. */
export const DECISION_BACKEND_IDS = ["off", "deterministic", "completion", "typesafe"] as const;
export type DecisionBackendId = (typeof DECISION_BACKEND_IDS)[number];

/** What the layer may do with an answer (report §5.4). */
export type DecisionAuthority = "recommend" | "select-eligible" | "request-review" | "gate";

/** Privacy tiers (report §5.9). `full-context` is this host's default — see docs. */
export const DECISION_PRIVACY_MODES = ["no-network", "local-only", "metadata", "full-context"] as const;
export type DecisionPrivacyMode = (typeof DECISION_PRIVACY_MODES)[number];

/** What a feature does when the layer abstains. Never another provider (§5.9(3), I12). */
export const DECISION_FALLBACKS = ["existing", "deterministic", "none"] as const;
export type DecisionFallback = (typeof DECISION_FALLBACKS)[number];

// ═══════════════════════════════════════════════════════════════════════════
// State
// ═══════════════════════════════════════════════════════════════════════════

export type DecisionStatePayload = string | Readonly<Record<string, unknown>> | readonly unknown[];

/** Structured native instructions and criteria, including explicit null entries. */
export type DecisionContent = JudgmentContent;

/**
 * The evidence a decision is allowed to see, already redacted and measured.
 *
 * `redactedFields` holds field *paths* only — never values (INVARIANT-P1).
 */
export interface DecisionState {
	/** sha256(payload canonical JSON, promptGeneration, promptSequence). */
	snapshotId: string;
	/** Git commit, or `dirty:<treeHash>` for an uncommitted tree. */
	workspaceId: string;
	/** sha256(approvalMode, tools.approval, active tool names, bash.patterns digest). */
	permissionScopeId: string;
	/** Paths of fields dropped by redaction/privacy tiering. Never values. */
	redactedFields: string[];
	/** Serialized size actually sent, in bytes. Compared against `maxStateBytes`. */
	bytes: number;
	/**
	 * Highest privacy tier present in `payload` (report §5.9):
	 * 1 = local identifiers, 2 = metadata (our own labels, counts, scalars),
	 * 3 = excerpt / free text. Unset is treated as 3, the conservative case.
	 */
	tier?: 1 | 2 | 3;
	payload: DecisionStatePayload;
}

// ═══════════════════════════════════════════════════════════════════════════
// Questions
// ═══════════════════════════════════════════════════════════════════════════

export type DecisionQuestionKind = "choice" | "score" | "noul" | "box";

/** Documented vendor caps (report §5.4.1) — also build-time invariants (§5.4). */
export const MAX_CHOICE_OPTIONS = 255;
export const MIN_SCORE_LEVELS = 2;
export const MAX_SCORE_LEVELS = 10;

export interface DecisionCandidate {
	/** Opaque local id. Never sent as a label; mapped back after validation. */
	id: string;
	/** Wire key for this option. Unique per question, injective to `id`. */
	label: string;
	/** Option criteria text, or a structured state pointer. */
	text: DecisionContent;
}

export interface DecisionQuestionBase {
	id: string;
	version: number;
	instructions: DecisionContent;
	/** `false` ⇒ never cached, never served from cache (I13). */
	cacheable: boolean;
	/**
	 * Declared by the POLICY, never by the response. A missing answer to a
	 * non-optional question abstains the whole decision with
	 * `incomplete-answer-set`.
	 */
	optional?: boolean;
}

export interface ChoiceQuestion extends DecisionQuestionBase {
	kind: "choice";
	/** 1..255 including sentinels. */
	candidates: DecisionCandidate[];
	allowNone?: boolean;
}

export interface ScoreQuestion extends DecisionQuestionBase {
	kind: "score";
	/** 2..10 level descriptions, ordered low → high. */
	levels: DecisionContent[];
}

export interface NoulQuestion extends DecisionQuestionBase {
	kind: "noul";
	criteria?: { true: DecisionContent; false: DecisionContent };
}

/** Image localization is advisory only; automatic policies do not consume boxes. */
export interface BoxQuestion extends DecisionQuestionBase {
	kind: "box";
}

export type DecisionQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion | BoxQuestion;

export interface DecisionRequest {
	contractVersion: typeof DECISION_CONTRACT_VERSION;
	feature: DecisionFeature;
	state: DecisionState;
	questions: DecisionQuestion[];
	policyVersion: number;
	/** Images are transported separately from JSON state and are never redacted as text. */
	assets?: Record<string, JudgmentImageAsset>;
	/** Explicit per-request native transport options; credentials remain model-owned. */
	headers?: Record<string, string>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Answers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Where a confidence number came from (I9).
 *
 * `distribution` — derived from the returned probability mass (Choice/Score).
 * `self-report`  — a model said so (the `completion` baseline only).
 * `native`      — native Box confidence, not a probability distribution.
 * `none`         — Noul answers and the deterministic backend: no confidence.
 */
export type DecisionConfidenceKind = "distribution" | "self-report" | "native" | "none";

export type DecisionAnswer =
	| {
			kind: "choice";
			/** Local candidate id, resolved from an exact label match (I8). */
			candidateId: string;
			/**
			 * Absent when the backend publishes no distribution (the
			 * `completion` baseline). Present ⇒ must sum to 1 ± 0.02 (§5.5).
			 */
			probabilities?: Record<string, number>;
			/**
			 * Absent ⇒ no confidence is available, and every confidence-gated
			 * policy rule abstains rather than assuming high confidence.
			 */
			confidence?: number;
			confidenceKind: DecisionConfidenceKind;
	  }
	| {
			kind: "score";
			/**
			 * In [0, levelCount - 1]. MAY be fractional: a probability-weighted
			 * mean over the rubric levels is the vendor's normal answer shape.
			 */
			score: number;
			levelCount: number;
			probabilities?: Record<string, number>;
			legend?: Record<string, DecisionContent>;
			confidence?: number;
			confidenceKind: DecisionConfidenceKind;
	  }
	| {
			kind: "noul";
			/** Nouls carry no confidence (I9). */
			noul: number;
			confidenceKind: "none";
	  }
	| {
			kind: "box";
			box: BoxEdges;
			confidence: number;
			confidenceKind: "native";
	  };

export type DecisionAbstainReason =
	| "backend-off"
	| "disabled"
	| "shadow"
	| "breaker-open"
	| "recursion-guard"
	| "privacy-blocked"
	| "state-too-large"
	| "deadline-exceeded"
	| "cancelled"
	| "validation-failed"
	| "missing-answer"
	| "below-threshold"
	| "contradictory"
	| "catalogue-empty"
	| "catalogue-too-large"
	| "spend-cap"
	| "stale-snapshot"
	| "unsupported-by-backend"
	/** No credential/URL configured for the selected backend. */
	| "no-credential"
	/** Catalogue exceeded the backend's own option cap. */
	| "too-many-options"
	/** The backend failed after its bounded retries (see `DecisionError`). */
	| "backend-error"
	/** `buildState` returned `undefined`: code already knows the answer. */
	| "deterministic-sufficient"
	/** A required (non-optional) question had no answer. */
	| "incomplete-answer-set";

export interface DecisionError {
	kind:
		| "auth"
		| "quota"
		| "rate-limit"
		| "overload"
		| "validation"
		| "transport"
		| "timeout"
		| "cancelled"
		| "malformed";
	httpStatus?: number;
	/** Vendor error code, when the response carries one. */
	code?: string;
	retryable: boolean;
	detail?: string;
}

export interface DecisionQuestionResult {
	questionId: string;
	version: number;
	answer?: DecisionAnswer;
	abstained: boolean;
	abstainReason?: DecisionAbstainReason;
	error?: DecisionError;
}

export interface DecisionProvenance {
	backend: DecisionBackendId;
	modelVersion: string;
	/** Native candidate route, separate from the actual response modelVersion. */
	api?: string;
	provider?: string;
	requestedModel?: string;
	/** Route a gateway reported serving in place of the requested model; such results are never cached. */
	gatewayRoute?: JudgmentGatewayRoute;
	policyVersion: number;
	snapshotId: string;
	workspaceId: string;
	permissionScopeId: string;
	cacheHit: boolean;
	/** Total attempts spent inside the entry deadline (1 = no retry). */
	attempts: number;
	requestId?: string;
}

export interface DecisionUsage {
	inputTokens?: number;
	outputTokens?: number;
	estCostUsd?: number;
}

export interface DecisionResult {
	contractVersion: typeof DECISION_CONTRACT_VERSION;
	/** Keyed by question id; an entry exists for every requested question. */
	results: Record<string, DecisionQuestionResult>;
	usage?: DecisionUsage;
	timing: { startedAtMs: number; durationMs: number; deadlineMs: number; timedOut: boolean };
	provenance: DecisionProvenance;
	error?: DecisionError;
}

/** Templated log/diagnostic reason. Never model-authored prose (INVARIANT-D1). */
export type DecisionReasonCode =
	| "applied"
	| "below_threshold"
	| "margin_too_small"
	| "abstain_low_confidence"
	| "abstain_no_candidate"
	| "probabilities_unreliable"
	| "validation_failed"
	| "breaker_open"
	| "spend_cap"
	| "privacy_blocked"
	| "state_too_large"
	| "deadline_exceeded"
	| "cancelled"
	| "stale_snapshot"
	| "recursion_guard"
	| "shadow_only"
	| "suggest_only"
	| "policy_gate"
	| "provider_substitution"
	| "disabled"
	| "unsupported_by_backend"
	| "incomplete_answer_set"
	| "contradictory"
	| "catalogue_empty"
	| "catalogue_too_large"
	| "deterministic_sufficient"
	/** A gate question decided the task does not need the feature at all. */
	| "not_needed";

/** The unrelated return type of `decide()` — `DecisionOutcome` is not a log record. */
export interface DecisionOutcome<TOut> {
	/** What the caller may act on. Absent in `shadow`/`suggest`. */
	applied?: TOut;
	/** What the layer would have done. Always populated when an answer existed. */
	proposed?: TOut;
	reason: DecisionReasonCode;
	result?: DecisionResult;
}

// ═══════════════════════════════════════════════════════════════════════════
// Policy
// ═══════════════════════════════════════════════════════════════════════════

/**
 * A feature's policy: how to build state and questions, and how to consume an
 * answer. `decide`/`fallback` are PURE and SYNC — they take no context and can
 * therefore never trigger another decision (I3).
 */
export interface DecisionPolicy<TIn, TOut> {
	readonly feature: DecisionFeature;
	readonly policyVersion: number;
	readonly authority: DecisionAuthority;
	/** Per (feature, backend) thresholds. Never one global number (I10). */
	readonly thresholds: Partial<Record<DecisionBackendId, Readonly<Record<string, number>>>>;
	/** `undefined` ⇒ a deterministic answer already exists: do not call a backend. */
	buildState(input: TIn, ctx: DecisionCallContext): DecisionState | undefined;
	buildQuestions(input: TIn, state: DecisionState): DecisionQuestion[];
	decide(result: DecisionResult, input: TIn): DecisionOutcome<TOut>;
	fallback(input: TIn, reason: DecisionAbstainReason): DecisionOutcome<TOut>;
}

// ═══════════════════════════════════════════════════════════════════════════
// Backends
// ═══════════════════════════════════════════════════════════════════════════

/** Per-feature log verbosity. `inherit` is resolved away by `resolve.ts`. */
export type DecisionLogLevel = "off" | "decisions" | "verbose";

/**
 * One feature's resolved knobs (`decision.<feature>.*`), produced by
 * `resolveFeatureConfig` and carried on every call context so a backend never
 * re-reads settings mid-call.
 */
export interface DecisionFeatureConfig {
	readonly feature: DecisionFeature;
	/** Already clamped: project config may lower but never raise (I19). */
	readonly mode: DecisionMode;
	/** Requested backend after `inherit` resolution. */
	readonly backendId: DecisionBackendId;
	/** Model override for the `completion` backend; `""` = policy default. */
	readonly model: string;
	readonly deadlineMs: number;
	readonly retries: number;
	readonly maxStateBytes: number;
	readonly concurrency: number;
	readonly spendCapUsd: number;
	readonly fallback: DecisionFallback;
	readonly log: DecisionLogLevel;
}

export interface DecisionCapabilities {
	choice: boolean;
	score: boolean;
	noul: boolean;
	/** Optional native capabilities; old backends remain text-only by default. */
	box?: boolean;
	assets?: boolean;
	headers?: boolean;
	maxChoiceOptions: number;
	maxScoreLevels: number;
	/** Many questions over one shared state in a single call. */
	batch: boolean;
	/** Our cap, not a vendor limit. */
	maxStateBytes: number;
	confidenceKind: DecisionConfidenceKind;
	/**
	 * What the resolved judge absorbs in one request, for callers that size
	 * candidate pools: questions before the judge splits the request, state
	 * tokens, and items at which answers stay sharp. Absent when the backend
	 * advertises no judge limits; the caller then keeps its fixed caps.
	 */
	maxQuestionsPerRequest?: number;
	maxStateTokens?: number;
	sharpBatch?: number;
}

export type DecisionBreakerState = "closed" | "open" | "half-open";

export interface DecisionBackendStatus {
	id: DecisionBackendId;
	/** Credential/URL present — determined WITHOUT any network call (I2). */
	configured: boolean;
	/**
	 * Whether a call would be attempted at all, derived locally:
	 * `configured && breaker !== "open"`. Never a probe (I2).
	 */
	availability: "available" | "unavailable";
	breaker: DecisionBreakerState;
	lastError?: DecisionError;
	callsThisSession: number;
	spendThisSessionUsd: number;
	/** Post-call estimates by feature; absent means only the aggregate is known. */
	spendByFeatureUsd?: Partial<Record<DecisionFeature, number>>;
}

export interface DecisionBackend {
	readonly id: DecisionBackendId;
	readonly modelVersion: string;
	readonly capabilities: DecisionCapabilities;
	/** False when moving aliases or dynamic transport options prevent a stable cache identity. */
	readonly cacheable?: boolean;
	/** Bind call-time model routing before capabilities, status and cache identity are read. */
	prepare?(ctx: DecisionPrepareContext): void;
	/** Pure/local, never a request. */
	status(): DecisionBackendStatus;
	evaluate(req: DecisionRequest, ctx: DecisionCallContext): Promise<DecisionResult>;
	// Backends own their bounded retries/backoff under ctx.signal and deadlineAtMs.
	// The entry layer calls evaluate once, never multiplying that attempt budget.
}

/** What a backend needs to bind its model routing: the call identity, never the deadline. */
export type DecisionPrepareContext = Pick<
	DecisionCallContext,
	"feature" | "sessionId" | "inferenceSession" | "modelRegistry" | "sink" | "costGate" | "telemetry"
>;

/**
 * Call context threaded from the caller into every stage.
 *
 * `signal` is already the combination of the caller's signal and the single
 * entry deadline (§5.3/I15), so a backend must never create its own timer:
 * honor `signal` and bound retries with `deadlineAtMs`.
 */
export interface DecisionCallContext {
	signal: AbortSignal;
	/** Absolute wall-clock ms at which the entry deadline expires. */
	deadlineAtMs: number;
	/** Extra attempts permitted inside the deadline (0 = single attempt). */
	retries: number;
	/** Prompt generation at build time — staleness identity. */
	generation: number;
	/** `#promptSequence` at build time. */
	sequence: number;
	sessionId: string;
	inferenceSession?: InferenceSessionContext | Promise<InferenceSessionContext>;
	agentKind: "main" | "sub";
	/** Origin guard input; NOT `agentKind` (report §5.3). */
	isAdvisorSession: boolean;
	/** Decision recursion depth, not the ordinary agent spawn depth. */
	depth: number;
	/** Decision-caused spawn depth; 0 for an ordinary call. */
	decisionDepth: number;
	feature: DecisionFeature;
	/** Resolved `decision.<feature>.*` knobs for this call. */
	config: DecisionFeatureConfig;
	/**
	 * The caller session's model registry and shared /login credential source.
	 *
	 * It is a per-session object built with that session's auth storage, so it
	 * cannot be reconstructed inside a backend without losing the session's
	 * credentials. Absent ⇒ the `completion` backend reports
	 * `availability: "unavailable"` and abstains `no-credential`.
	 */
	modelRegistry?: ModelRegistry;
	/** Session journal; when it is also a usage ledger, the judge bills its attempts there. */
	sink?: DecisionLogSink;
	/** The session tree's cost gate, checked and charged per judge attempt. */
	costGate?: JudgeDeps["costGate"];
	/** Host telemetry for the judge's per-attempt spans. */
	telemetry?: JudgeDeps["telemetry"];
}

// ═══════════════════════════════════════════════════════════════════════════
// Decision log (report §5.8, §4.O)
// ═══════════════════════════════════════════════════════════════════════════

export interface DecisionLogScore {
	questionId: string;
	kind: DecisionQuestionKind;
	candidateId?: string;
	score?: number;
	noul?: number;
	confidence?: number;
	confidenceKind: DecisionConfidenceKind;
	/** Top-3 max. */
	probabilitiesTop?: Array<[string, number]>;
	abstained?: boolean;
	abstainReason?: DecisionAbstainReason;
}

/**
 * `appendCustomEntry("decision", record)` payload.
 *
 * There is deliberately NO outcome field: adjudicated outcomes live in the
 * separate `decision-outcome` record, so a missing label can never be read as
 * a success (§4.O).
 */
export interface DecisionLogRecord {
	v: 1;
	/** Primary key; generated at `decide()` entry, echoed by later records. */
	decisionId: string;
	/** Journal entry id returned by `appendCustomEntry`, stored once known. */
	journalEntryId?: string;
	feature: DecisionFeature;
	mode: Exclude<DecisionMode, "off">;
	authority: DecisionAuthority;
	snapshotId: string;
	workspaceId: string;
	permissionScopeId: string;
	candidateCatalogueHash: string;
	skillCatalogueDigest?: string;
	toolCatalogueDigest?: string;
	questionHash: string;
	policyVersion: number;
	backend: DecisionBackendId;
	modelVersion: string;
	requestedModelVersion: string;
	cacheHit: boolean;
	scores: DecisionLogScore[];
	/** Candidate ids the decision proposed. */
	proposed: string[];
	/** Candidate ids execution actually used. */
	applied: string[];
	reason: DecisionReasonCode;
	/** Ids/refs only — tool-result ids, session entry ids, `artifact://` refs. */
	evidence: string[];
	timing: { durationMs: number; deadlineMs: number; timedOut: boolean };
	usage?: DecisionUsage;
	failure?: { kind: DecisionError["kind"]; httpStatus?: number; attempts?: number };
	override?: { by: "user" | "policy"; atMs: number; from: string[]; to: string[] };
	stateBytes: number;
	redactedFields: string[];
}

/** `appendCustomEntry("decision-outcome", record)` payload (§4.O). */
export interface DecisionOutcomeRecord {
	v: 1;
	decisionId: string;
	atMs: number;
	observedOutcome: "success" | "failure" | "partial" | "cancelled" | "unknown";
	evidenceRefs: string[];
	override?: { actor: "user" | "operator"; chosenIds: string[]; reasonCode?: DecisionReasonCode };
	label?: { value: string; labelerId: string; labelVersion: number; confidence: "adjudicated" | "provisional" };
}

export const DECISION_LOG_CUSTOM_TYPE = "decision";
export const DECISION_OUTCOME_CUSTOM_TYPE = "decision-outcome";
