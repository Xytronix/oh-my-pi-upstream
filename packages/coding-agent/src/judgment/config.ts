/** One native configuration and credential boundary for policy and legacy judgments. */
import { type ApiKey, type JudgmentResult, type Model, TYPESAFE_PROVIDER } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import {
	readTrustedGlobalSetting,
	resolveJudgmentEnabled,
	resolvePrivacyMode,
	resolveTypesafeConfig,
} from "../decision/resolve";
import { cfgDisabledProviders, cfgModelRoles } from "../config/model-settings";
import {
	cfgDecisionPrivacyCompletionRecipients,
	cfgDecisionPrivacyMode,
	cfgDecisionTypesafeApiKey,
	cfgDecisionTypesafeApiKeyEnv,
	cfgDecisionTypesafeBaseUrl,
	cfgDecisionTypesafeModel,
	cfgDecisionTypesafeRetryableStatuses,
} from "../decision/settings";
import {
	cfgJudgmentAttemptTimeoutMs,
	cfgJudgmentEnabled,
	cfgJudgmentPrivacyCompletionRecipients,
	cfgJudgmentPrivacyMode,
	cfgJudgmentTypesafeBaseUrl,
	cfgJudgmentTypesafeModel,
} from "./settings";
import { cfgRetryFallbackChains } from "../session/settings";

export interface SharedTypeSafeConfig {
	baseUrl: string;
	model: string;
}
export type TypeSafeCredentialSource = "auth-storage" | "environment" | "legacy-environment" | "legacy-config" | "none";
export interface TypeSafeCredential {
	apiKey?: ApiKey;
	source: TypeSafeCredentialSource;
}
const legacyWarnings = new WeakSet<Settings>();
const lastModels = new WeakMap<Settings, Pick<JudgmentResult, "model" | "provider" | "confidenceKind">>();
export function recordJudgmentModel(
	settings: Settings,
	result: Pick<JudgmentResult, "model" | "provider" | "confidenceKind">,
): void {
	lastModels.set(settings, { model: result.model, provider: result.provider, confidenceKind: result.confidenceKind });
}

export function resolveTypeSafeConfig(settings: Settings): SharedTypeSafeConfig {
	const { model, baseUrl } = resolveTypesafeConfig(settings);
	return { model, baseUrl };
}

export function isTypeSafeProviderEnabled(settings: Settings): boolean {
	const globalDisabled = readTrustedGlobalSetting(settings, cfgDisabledProviders);
	return (
		!cfgDisabledProviders.get(settings).includes(TYPESAFE_PROVIDER) &&
		!(Array.isArray(globalDisabled) && globalDisabled.includes(TYPESAFE_PROVIDER))
	);
}

/** Pure resolution: constructing the AuthStorage resolver never probes a credential. */
export function resolveTypeSafeCredential(
	settings: Settings,
	registry?: Pick<ModelRegistry, "authStorage">,
	sessionId?: string,
): TypeSafeCredential {
	if (!isTypeSafeProviderEnabled(settings)) return { source: "none" };
	const authKeys = registry?.authStorage?.keys;
	const authSource = authKeys?.source(TYPESAFE_PROVIDER, { env: "aliases" });
	if (authKeys && authSource) {
		const source = authSource.kind === "env" ? "environment" : "auth-storage";
		return { apiKey: authKeys.resolver(TYPESAFE_PROVIDER, { sessionId }), source };
	}
	const standard = process.env.TYPESAFE_API_KEY?.trim();
	if (standard) return { apiKey: standard, source: "environment" };
	const envName = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKeyEnv);
	const legacyEnv =
		typeof envName === "string" && envName !== "TYPESAFE_API_KEY" ? process.env[envName]?.trim() : undefined;
	if (legacyEnv) return { apiKey: legacyEnv, source: "legacy-environment" };
	const configured = readTrustedGlobalSetting(settings, cfgDecisionTypesafeApiKey);
	if (typeof configured === "string" && configured.trim())
		return { apiKey: configured.trim(), source: "legacy-config" };
	return { source: "none" };
}
export function warnLegacyTypeSafeCredential(settings: Settings, source: TypeSafeCredentialSource): void {
	if (!source.startsWith("legacy-") || legacyWarnings.has(settings)) return;
	legacyWarnings.add(settings);
	logger.warn(
		"TypeSafe legacy credential configuration is deprecated; use /login typesafe or omp judgment migrate-auth.",
	);
}
/** `judge` role chain as `provider/id` in attempt order, or `unresolved` without a registry. */
function formatJudgeChain(chain: readonly Model[] | undefined): string {
	if (chain === undefined) return "unresolved";
	return chain.length === 0 ? "none" : chain.map(model => `${model.provider}/${model.id}`).join(" → ");
}

/** One-line summary; `chain` is the native `judge` role chain every judgment caller dispatches through. */
export function sharedJudgmentStatus(settings: Settings, chain: readonly Model[] | undefined): string {
	const last = lastModels.get(settings);
	const observed = last
		? ` last=${last.provider}/${last.model} evidence=${last.confidenceKind ?? "unknown"}`
		: " last=not-observed";
	return `shared judgment: enabled=${resolveJudgmentEnabled(settings)} privacy=${resolvePrivacyMode(settings)} chain=${formatJudgeChain(chain)}${observed}`;
}

/** Stop in-flight work if its governing configuration changes. */
export function createJudgmentPolicyScope(
	settings: Settings,
	parent?: AbortSignal,
): { signal: AbortSignal; dispose: () => void } {
	const controller = new AbortController();
	const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
	const unsubscribe = settings.onEffectiveChange(
		[
			cfgJudgmentAttemptTimeoutMs,
			cfgJudgmentEnabled,
			cfgJudgmentPrivacyCompletionRecipients,
			cfgJudgmentPrivacyMode,
			cfgJudgmentTypesafeBaseUrl,
			cfgJudgmentTypesafeModel,
			cfgDecisionPrivacyCompletionRecipients,
			cfgDecisionPrivacyMode,
			cfgDecisionTypesafeApiKey,
			cfgDecisionTypesafeApiKeyEnv,
			cfgDecisionTypesafeBaseUrl,
			cfgDecisionTypesafeModel,
			cfgDecisionTypesafeRetryableStatuses,
			cfgDisabledProviders,
			cfgModelRoles,
			cfgRetryFallbackChains,
		],
		() => {
			controller.abort(new DOMException("Judgment policy changed", "AbortError"));
		},
	);
	function dispose(): void {
		unsubscribe();
		signal.removeEventListener("abort", dispose);
	}
	if (signal.aborted) dispose();
	else signal.addEventListener("abort", dispose, { once: true });
	return { signal, dispose };
}
