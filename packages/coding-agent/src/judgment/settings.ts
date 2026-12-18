/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 *
 * Shared trusted-global controls for legacy judgments and policy decisions.
 * Config-file / `omp config` only: no settings-panel surface.
 */
import { TYPESAFE_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/discovery";
import { TYPESAFE_DEFAULT_MODEL } from "@oh-my-pi/pi-ai/judgment/native";
import { register } from "../config/registry";

const EMPTY_STRING_ARRAY: string[] = [];

export const cfgJudgmentEnabled = register({
	id: "judgment.enabled",
	type: "boolean",
	default: true,
});

/**
 * Native System One work should fail over before a stalled route consumes an interactive caller's deadline.
 * Total provider budget for one native judge candidate, including setup and retries.
 */
export const cfgJudgmentAttemptTimeoutMs = register({
	id: "judgment.attemptTimeoutMs",
	type: "number",
	default: 3_000,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw <= 0) {
			throw new Error("judgment.attemptTimeoutMs must be a positive safe integer");
		}
	},
});

/** Delay before a still-pending judge candidate is raced against the next configured fallback; 0 disables. */
export const cfgJudgmentHedgeAfterMs = register({
	id: "judgment.hedgeAfterMs",
	type: "number",
	default: 0,
	validate: raw => {
		if (raw === undefined || raw === null) return;
		if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
			throw new Error("judgment.hedgeAfterMs must be a non-negative safe integer");
		}
	},
});

export const cfgJudgmentTypesafeBaseUrl = register({
	id: "judgment.typesafe.baseUrl",
	type: "string",
	default: TYPESAFE_DEFAULT_BASE_URL,
});

export const cfgJudgmentTypesafeModel = register({
	id: "judgment.typesafe.model",
	type: "string",
	default: TYPESAFE_DEFAULT_MODEL,
});

export const cfgJudgmentPrivacyMode = register({
	id: "judgment.privacy.mode",
	type: "enum",
	values: ["no-network", "local-only", "metadata", "full-context"] as const,
	default: "full-context",
});

export const cfgJudgmentPrivacyCompletionRecipients = register({
	id: "judgment.privacy.completionRecipients",
	type: "array",
	default: EMPTY_STRING_ARRAY,
});
