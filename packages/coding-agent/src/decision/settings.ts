/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 *
 * Config-file / `omp config` only: no `ui` metadata, so the decision layer
 * adds no settings tab and no UI surface. `decision.backend: off` (default)
 * makes every feature inert and loads no vendor backend module (INVARIANT-I1).
 */
import { TYPESAFE_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/discovery";
import { TYPESAFE_DEFAULT_MODEL } from "@oh-my-pi/pi-ai/judgment/native";
import { register } from "../config/registry";

const EMPTY_STRING_ARRAY: string[] = [];
const DECISION_RETRYABLE_STATUSES: number[] = [408, 429, 500, 502, 503, 504, 529];

export const cfgDecisionBackend = register({
	id: "decision.backend",
	type: "enum",
	values: ["off", "deterministic", "completion", "typesafe"] as const,
	default: "off",
});

export const cfgDecisionTypesafeBaseUrl = register({
	id: "decision.typesafe.baseUrl",
	type: "string",
	default: TYPESAFE_DEFAULT_BASE_URL,
});

export const cfgDecisionTypesafeApiKeyEnv = register({
	id: "decision.typesafe.apiKeyEnv",
	type: "string",
	default: "TYPESAFE_API_KEY",
});

// Read lazily at first call; env wins. No startup request (INVARIANT-I2).

export const cfgDecisionTypesafeApiKey = register({
	id: "decision.typesafe.apiKey",
	type: "string",
	default: undefined,
	credential: true,
});

// Exact versions retain decision caching; documented rolling aliases are also
// supported and bypass the cache while recording the concrete returned model.

export const cfgDecisionTypesafeModel = register({
	id: "decision.typesafe.model",
	type: "string",
	default: TYPESAFE_DEFAULT_MODEL,
});

export const cfgDecisionTypesafeRetryableStatuses = register({
	id: "decision.typesafe.retryableStatuses",
	type: "array",
	default: DECISION_RETRYABLE_STATUSES,
});

// Privacy is OPEN by default on this host: `full-context` permits excerpt
// and free-text state. Lower it to `metadata`/`local-only`/`no-network` to
// restrict what may leave the host. Secret redaction always runs.

export const cfgDecisionPrivacyMode = register({
	id: "decision.privacy.mode",
	type: "enum",
	values: ["no-network", "local-only", "metadata", "full-context"] as const,
	default: "full-context",
});

// Authorized recipients for the `completion` backend, as `provider/model`
// patterns. Empty = any configured model (no recipient restriction).

export const cfgDecisionPrivacyCompletionRecipients = register({
	id: "decision.privacy.completionRecipients",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

export const cfgDecisionCircuitBreakerFailureThreshold = register({
	id: "decision.circuitBreaker.failureThreshold",
	type: "number",
	default: 3,
});

export const cfgDecisionCircuitBreakerCooldownMs = register({
	id: "decision.circuitBreaker.cooldownMs",
	type: "number",
	default: 60_000,
});

export const cfgDecisionCircuitBreakerHalfOpenProbes = register({
	id: "decision.circuitBreaker.halfOpenProbes",
	type: "number",
	default: 1,
});

// A decision never triggers a decision (INVARIANT-I3).

export const cfgDecisionMaxDepth = register({
	id: "decision.maxDepth",
	type: "number",
	default: 0,
});

// Depth ceiling for decision-caused subagent spawns (INVARIANT-I4).

export const cfgDecisionMaxSpawnDepth = register({
	id: "decision.maxSpawnDepth",
	type: "number",
	default: 1,
});

export const cfgDecisionLog = register({
	id: "decision.log",
	type: "enum",
	values: ["off", "decisions", "verbose"] as const,
	default: "decisions",
});

// Manual eval helpers and the agent-facing tool are independently opt-in.
// The tool changes the model tool signature, so it remains off by default.

export const cfgDecisionEvalEnabled = register({
	id: "decision.eval.enabled",
	type: "boolean",
	default: false,
});

export const cfgDecisionToolEnabled = register({
	id: "decision.tool.enabled",
	type: "boolean",
	default: false,
});

// Skills projection is frozen at the new-session boundary, never per turn.

export const cfgDecisionSkillsVariant = register({
	id: "decision.skills.variant",
	type: "enum",
	values: ["roster", "progressive"] as const,
	default: "roster",
});

/**
 * Broad-stage ranker for skill selection. `rerank` scores the catalogue with the `rerank` model
 * role (when assigned) instead of the judge's per-skill relevance questions; the judge still
 * decides fit. Trusted-global: it sends the request to the rerank provider.
 */
export const cfgDecisionSkillsRanker = register({
	id: "decision.skills.ranker",
	type: "enum",
	values: ["judge", "rerank"] as const,
	default: "judge",
});

export const cfgDecisionSkillsMode = register({
	id: "decision.skills.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionSkillsBackend = register({
	id: "decision.skills.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionSkillsModel = register({
	id: "decision.skills.model",
	type: "string",
	default: "",
});

export const cfgDecisionSkillsDeadlineMs = register({
	id: "decision.skills.deadlineMs",
	type: "number",
	default: 4000,
});

export const cfgDecisionSkillsRetries = register({
	id: "decision.skills.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionSkillsMaxStateBytes = register({
	id: "decision.skills.maxStateBytes",
	type: "number",
	default: 200_000,
});

export const cfgDecisionSkillsConcurrency = register({
	id: "decision.skills.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionSkillsSpendCapUsd = register({
	id: "decision.skills.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionSkillsFallback = register({
	id: "decision.skills.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionSkillsLog = register({
	id: "decision.skills.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionRuleReviewMode = register({
	id: "decision.ruleReview.mode",
	type: "enum",
	values: ["off", "suggest"] as const,
	default: "off",
});

export const cfgDecisionRuleReviewBackend = register({
	id: "decision.ruleReview.backend",
	type: "enum",
	values: ["inherit", "off", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionRuleReviewModel = register({
	id: "decision.ruleReview.model",
	type: "string",
	default: "",
});

export const cfgDecisionRuleReviewDeadlineMs = register({
	id: "decision.ruleReview.deadlineMs",
	type: "number",
	default: 4000,
});

export const cfgDecisionRuleReviewRetries = register({
	id: "decision.ruleReview.retries",
	type: "number",
	default: 0,
});

export const cfgDecisionRuleReviewMaxStateBytes = register({
	id: "decision.ruleReview.maxStateBytes",
	type: "number",
	default: 96000,
});

export const cfgDecisionRuleReviewConcurrency = register({
	id: "decision.ruleReview.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionRuleReviewSpendCapUsd = register({
	id: "decision.ruleReview.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionRuleReviewFallback = register({
	id: "decision.ruleReview.fallback",
	type: "enum",
	values: ["none"] as const,
	default: "none",
});

export const cfgDecisionRuleReviewLog = register({
	id: "decision.ruleReview.log",
	type: "enum",
	values: ["inherit", "off", "decisions"] as const,
	default: "inherit",
});

export const cfgDecisionToolsCodeModeServers = register({
	id: "decision.tools.codeModeServers",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});

export const cfgDecisionToolsMode = register({
	id: "decision.tools.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionToolsBackend = register({
	id: "decision.tools.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionToolsModel = register({
	id: "decision.tools.model",
	type: "string",
	default: "",
});

export const cfgDecisionToolsDeadlineMs = register({
	id: "decision.tools.deadlineMs",
	type: "number",
	default: 4000,
});

export const cfgDecisionToolsRetries = register({
	id: "decision.tools.retries",
	type: "number",
	default: 0,
});

export const cfgDecisionToolsMaxStateBytes = register({
	id: "decision.tools.maxStateBytes",
	type: "number",
	default: 120_000,
});

export const cfgDecisionToolsConcurrency = register({
	id: "decision.tools.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionToolsSpendCapUsd = register({
	id: "decision.tools.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionToolsFallback = register({
	id: "decision.tools.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionToolsLog = register({
	id: "decision.tools.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionTurnTriageMode = register({
	id: "decision.turnTriage.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionTurnTriageBackend = register({
	id: "decision.turnTriage.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionTurnTriageModel = register({
	id: "decision.turnTriage.model",
	type: "string",
	default: "",
});

export const cfgDecisionTurnTriageDeadlineMs = register({
	id: "decision.turnTriage.deadlineMs",
	type: "number",
	default: 2600,
});

export const cfgDecisionTurnTriageRetries = register({
	id: "decision.turnTriage.retries",
	type: "number",
	default: 0,
});

export const cfgDecisionTurnTriageMaxStateBytes = register({
	id: "decision.turnTriage.maxStateBytes",
	type: "number",
	default: 40_000,
});

export const cfgDecisionTurnTriageConcurrency = register({
	id: "decision.turnTriage.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionTurnTriageSpendCapUsd = register({
	id: "decision.turnTriage.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionTurnTriageFallback = register({
	id: "decision.turnTriage.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionTurnTriageLog = register({
	id: "decision.turnTriage.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionSubagentRoutingMode = register({
	id: "decision.subagentRouting.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionSubagentRoutingBackend = register({
	id: "decision.subagentRouting.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionSubagentRoutingModel = register({
	id: "decision.subagentRouting.model",
	type: "string",
	default: "",
});

export const cfgDecisionSubagentRoutingDeadlineMs = register({
	id: "decision.subagentRouting.deadlineMs",
	type: "number",
	default: 2600,
});

export const cfgDecisionSubagentRoutingRetries = register({
	id: "decision.subagentRouting.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionSubagentRoutingMaxStateBytes = register({
	id: "decision.subagentRouting.maxStateBytes",
	type: "number",
	default: 24_000,
});

export const cfgDecisionSubagentRoutingConcurrency = register({
	id: "decision.subagentRouting.concurrency",
	type: "number",
	default: 4,
});

export const cfgDecisionSubagentRoutingSpendCapUsd = register({
	id: "decision.subagentRouting.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionSubagentRoutingFallback = register({
	id: "decision.subagentRouting.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionSubagentRoutingLog = register({
	id: "decision.subagentRouting.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionAdvisorScreenMode = register({
	id: "decision.advisorScreen.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionAdvisorScreenBackend = register({
	id: "decision.advisorScreen.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionAdvisorScreenModel = register({
	id: "decision.advisorScreen.model",
	type: "string",
	default: "",
});

export const cfgDecisionAdvisorScreenDeadlineMs = register({
	id: "decision.advisorScreen.deadlineMs",
	type: "number",
	default: 2600,
});

export const cfgDecisionAdvisorScreenRetries = register({
	id: "decision.advisorScreen.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionAdvisorScreenMaxStateBytes = register({
	id: "decision.advisorScreen.maxStateBytes",
	type: "number",
	default: 60_000,
});

export const cfgDecisionAdvisorScreenConcurrency = register({
	id: "decision.advisorScreen.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionAdvisorScreenSpendCapUsd = register({
	id: "decision.advisorScreen.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionAdvisorScreenFallback = register({
	id: "decision.advisorScreen.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionAdvisorScreenLog = register({
	id: "decision.advisorScreen.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionWorkloadBranchMode = register({
	id: "decision.workloadBranch.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionWorkloadBranchBackend = register({
	id: "decision.workloadBranch.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionWorkloadBranchModel = register({
	id: "decision.workloadBranch.model",
	type: "string",
	default: "",
});

export const cfgDecisionWorkloadBranchDeadlineMs = register({
	id: "decision.workloadBranch.deadlineMs",
	type: "number",
	default: 2000,
});

export const cfgDecisionWorkloadBranchRetries = register({
	id: "decision.workloadBranch.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionWorkloadBranchMaxStateBytes = register({
	id: "decision.workloadBranch.maxStateBytes",
	type: "number",
	default: 60_000,
});

export const cfgDecisionWorkloadBranchConcurrency = register({
	id: "decision.workloadBranch.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionWorkloadBranchSpendCapUsd = register({
	id: "decision.workloadBranch.spendCapUsd",
	type: "number",
	default: 0.5,
});

export const cfgDecisionWorkloadBranchFallback = register({
	id: "decision.workloadBranch.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionWorkloadBranchLog = register({
	id: "decision.workloadBranch.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionRerankMode = register({
	id: "decision.rerank.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionRerankBackend = register({
	id: "decision.rerank.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionRerankModel = register({
	id: "decision.rerank.model",
	type: "string",
	default: "",
});

export const cfgDecisionRerankDeadlineMs = register({
	id: "decision.rerank.deadlineMs",
	type: "number",
	default: 2600,
});

export const cfgDecisionRerankRetries = register({
	id: "decision.rerank.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionRerankMaxStateBytes = register({
	id: "decision.rerank.maxStateBytes",
	type: "number",
	default: 400_000,
});

export const cfgDecisionRerankConcurrency = register({
	id: "decision.rerank.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionRerankSpendCapUsd = register({
	id: "decision.rerank.spendCapUsd",
	type: "number",
	default: 0.5,
});

export const cfgDecisionRerankFallback = register({
	id: "decision.rerank.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "deterministic",
});

export const cfgDecisionRerankLog = register({
	id: "decision.rerank.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionContextSelectMode = register({
	id: "decision.contextSelect.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionContextSelectBackend = register({
	id: "decision.contextSelect.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionContextSelectModel = register({
	id: "decision.contextSelect.model",
	type: "string",
	default: "",
});

export const cfgDecisionContextSelectDeadlineMs = register({
	id: "decision.contextSelect.deadlineMs",
	type: "number",
	default: 1500,
});

export const cfgDecisionContextSelectRetries = register({
	id: "decision.contextSelect.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionContextSelectMaxStateBytes = register({
	id: "decision.contextSelect.maxStateBytes",
	type: "number",
	default: 400_000,
});

export const cfgDecisionContextSelectConcurrency = register({
	id: "decision.contextSelect.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionContextSelectSpendCapUsd = register({
	id: "decision.contextSelect.spendCapUsd",
	type: "number",
	default: 0.5,
});

export const cfgDecisionContextSelectFallback = register({
	id: "decision.contextSelect.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionContextSelectLog = register({
	id: "decision.contextSelect.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionToolResultTriageMode = register({
	id: "decision.toolResultTriage.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionToolResultTriageBackend = register({
	id: "decision.toolResultTriage.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionToolResultTriageModel = register({
	id: "decision.toolResultTriage.model",
	type: "string",
	default: "",
});

export const cfgDecisionToolResultTriageDeadlineMs = register({
	id: "decision.toolResultTriage.deadlineMs",
	type: "number",
	default: 800,
});

export const cfgDecisionToolResultTriageRetries = register({
	id: "decision.toolResultTriage.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionToolResultTriageMaxStateBytes = register({
	id: "decision.toolResultTriage.maxStateBytes",
	type: "number",
	default: 60_000,
});

export const cfgDecisionToolResultTriageConcurrency = register({
	id: "decision.toolResultTriage.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionToolResultTriageSpendCapUsd = register({
	id: "decision.toolResultTriage.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionToolResultTriageFallback = register({
	id: "decision.toolResultTriage.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionToolResultTriageLog = register({
	id: "decision.toolResultTriage.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionVerificationMode = register({
	id: "decision.verification.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionVerificationBackend = register({
	id: "decision.verification.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionVerificationModel = register({
	id: "decision.verification.model",
	type: "string",
	default: "",
});

export const cfgDecisionVerificationDeadlineMs = register({
	id: "decision.verification.deadlineMs",
	type: "number",
	default: 1500,
});

export const cfgDecisionVerificationRetries = register({
	id: "decision.verification.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionVerificationMaxStateBytes = register({
	id: "decision.verification.maxStateBytes",
	type: "number",
	default: 120_000,
});

export const cfgDecisionVerificationConcurrency = register({
	id: "decision.verification.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionVerificationSpendCapUsd = register({
	id: "decision.verification.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionVerificationFallback = register({
	id: "decision.verification.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionVerificationLog = register({
	id: "decision.verification.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionClosedSetMode = register({
	id: "decision.closedSet.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionClosedSetBackend = register({
	id: "decision.closedSet.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionClosedSetModel = register({
	id: "decision.closedSet.model",
	type: "string",
	default: "",
});

export const cfgDecisionClosedSetDeadlineMs = register({
	id: "decision.closedSet.deadlineMs",
	type: "number",
	default: 500,
});

export const cfgDecisionClosedSetRetries = register({
	id: "decision.closedSet.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionClosedSetMaxStateBytes = register({
	id: "decision.closedSet.maxStateBytes",
	type: "number",
	default: 24_000,
});

export const cfgDecisionClosedSetConcurrency = register({
	id: "decision.closedSet.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionClosedSetSpendCapUsd = register({
	id: "decision.closedSet.spendCapUsd",
	type: "number",
	default: 0.1,
});

export const cfgDecisionClosedSetFallback = register({
	id: "decision.closedSet.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "none",
});

export const cfgDecisionClosedSetLog = register({
	id: "decision.closedSet.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionInjectionScreenMode = register({
	id: "decision.injectionScreen.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionInjectionScreenBackend = register({
	id: "decision.injectionScreen.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionInjectionScreenModel = register({
	id: "decision.injectionScreen.model",
	type: "string",
	default: "",
});

export const cfgDecisionInjectionScreenDeadlineMs = register({
	id: "decision.injectionScreen.deadlineMs",
	type: "number",
	default: 800,
});

export const cfgDecisionInjectionScreenRetries = register({
	id: "decision.injectionScreen.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionInjectionScreenMaxStateBytes = register({
	id: "decision.injectionScreen.maxStateBytes",
	type: "number",
	default: 120_000,
});

export const cfgDecisionInjectionScreenConcurrency = register({
	id: "decision.injectionScreen.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionInjectionScreenSpendCapUsd = register({
	id: "decision.injectionScreen.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionInjectionScreenFallback = register({
	id: "decision.injectionScreen.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionInjectionScreenLog = register({
	id: "decision.injectionScreen.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

// Routes a message typed while the agent is working: steer the running turn
// now, or queue it as a follow-up for the next turn. `existing` fallback is
// the shipped behaviour (always steer), so an abstention never delays input.

export const cfgDecisionSteerRoutingMode = register({
	id: "decision.steerRouting.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionSteerRoutingBackend = register({
	id: "decision.steerRouting.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionSteerRoutingModel = register({
	id: "decision.steerRouting.model",
	type: "string",
	default: "",
});

export const cfgDecisionSteerRoutingDeadlineMs = register({
	id: "decision.steerRouting.deadlineMs",
	type: "number",
	default: 900,
});

export const cfgDecisionSteerRoutingRetries = register({
	id: "decision.steerRouting.retries",
	type: "number",
	default: 0,
});

export const cfgDecisionSteerRoutingMaxStateBytes = register({
	id: "decision.steerRouting.maxStateBytes",
	type: "number",
	default: 24_000,
});

export const cfgDecisionSteerRoutingConcurrency = register({
	id: "decision.steerRouting.concurrency",
	type: "number",
	default: 2,
});

export const cfgDecisionSteerRoutingSpendCapUsd = register({
	id: "decision.steerRouting.spendCapUsd",
	type: "number",
	default: 0.1,
});

export const cfgDecisionSteerRoutingFallback = register({
	id: "decision.steerRouting.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "existing",
});

export const cfgDecisionSteerRoutingLog = register({
	id: "decision.steerRouting.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});

export const cfgDecisionManualMode = register({
	id: "decision.manual.mode",
	type: "enum",
	values: ["off", "shadow", "suggest", "automatic"] as const,
	default: "off",
});

export const cfgDecisionManualBackend = register({
	id: "decision.manual.backend",
	type: "enum",
	values: ["inherit", "off", "deterministic", "completion", "typesafe"] as const,
	default: "inherit",
});

export const cfgDecisionManualModel = register({
	id: "decision.manual.model",
	type: "string",
	default: "",
});

export const cfgDecisionManualDeadlineMs = register({
	id: "decision.manual.deadlineMs",
	type: "number",
	default: 2600,
});

export const cfgDecisionManualRetries = register({
	id: "decision.manual.retries",
	type: "number",
	default: 1,
});

export const cfgDecisionManualMaxStateBytes = register({
	id: "decision.manual.maxStateBytes",
	type: "number",
	default: 120_000,
});

export const cfgDecisionManualConcurrency = register({
	id: "decision.manual.concurrency",
	type: "number",
	default: 1,
});

export const cfgDecisionManualSpendCapUsd = register({
	id: "decision.manual.spendCapUsd",
	type: "number",
	default: 0.25,
});

export const cfgDecisionManualFallback = register({
	id: "decision.manual.fallback",
	type: "enum",
	values: ["existing", "deterministic", "none"] as const,
	default: "none",
});

export const cfgDecisionManualLog = register({
	id: "decision.manual.log",
	type: "enum",
	values: ["inherit", "off", "decisions", "verbose"] as const,
	default: "inherit",
});
