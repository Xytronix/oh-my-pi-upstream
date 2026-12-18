import { requireSelectableEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import type { Api, Model } from "@oh-my-pi/pi-catalog/types";

/** Lift resolved conservative defaults for one explicit, unverified request only. */
export function manualReasoningCompat<T extends object>(compat: T): T {
	const variant =
		"whenThinking" in compat && typeof compat.whenThinking === "object" && compat.whenThinking !== null
			? compat.whenThinking
			: undefined;
	return {
		...compat,
		supportsReasoningEffort: true,
		supportsReasoningParams: true,
		omitReasoningEffort: false,
		...(variant ? { whenThinking: manualReasoningCompat(variant) } : {}),
	};
}

/**
 * Unknown catalog support is not a negative capability. A concrete caller
 * effort may use the transport's established mapping, without writing a
 * guessed thinking ladder back into the catalog or changing automatic calls.
 */
export function normalizeManualReasoningModel<TApi extends Api>(
	model: Model<TApi>,
	effort: string | undefined,
	disabled = false,
): Model<TApi> {
	if (model.reasoningEffortSupport !== "unknown" || effort === undefined || disabled) return model;
	requireSelectableEffort(model, effort);
	switch (model.api) {
		case "openai-completions":
		case "openai-responses":
		case "openai-codex-responses":
		case "azure-openai-responses":
		case "openrouter": {
			const compat = model.compat;
			if (compat === undefined)
				throw new Error(
					`Cannot represent unverified thinking effort ${effort} for ${model.provider}/${model.id}: missing transport compatibility`,
				);
			// TypeScript cannot narrow the conditional CompatOf<TApi> by this API switch.
			const manualCompat = manualReasoningCompat(compat) as Model<TApi>["compat"];
			return { ...model, reasoning: true, compat: manualCompat };
		}
		case "anthropic-messages":
		case "google-generative-ai":
		case "google-gemini-cli":
		case "google-vertex":
		case "ollama-chat":
			return { ...model, reasoning: true };
		default:
			throw new Error(
				`Cannot represent unverified thinking effort ${effort} for ${model.provider}/${model.id} on transport ${model.api}; configure verified reasoning controls for this transport.`,
			);
	}
}
