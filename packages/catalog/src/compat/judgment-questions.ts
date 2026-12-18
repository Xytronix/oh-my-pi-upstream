import type { Model } from "../types";
import { resolveCatalogPolicy } from "./catalog-policy";

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Most questions one System One judgment request to this model may carry: the
 * model-list source's published limit, else the `judgment-questions-max` axis,
 * or `undefined` when the endpoint takes any batch size.
 */
export function resolveJudgmentQuestionsMax(model: Model): number | undefined {
	return (
		positiveInteger(model.judgmentLimits?.questionsMax) ??
		positiveInteger(resolveCatalogPolicy(model).judgmentQuestionsMax)
	);
}

/** Most state tokens one judgment request to this model may carry (published, else `judgment-state-tokens`), or `undefined` when unassigned. */
export function resolveJudgmentStateTokens(model: Model): number | undefined {
	return (
		positiveInteger(model.judgmentLimits?.stateTokens) ??
		positiveInteger(resolveCatalogPolicy(model).judgmentStateTokens)
	);
}

/** Items per request at which this judge's answers stay sharp (published, else `judgment-batch-sharp`), or `undefined` when unassigned. */
export function resolveJudgmentBatchSharp(model: Model): number | undefined {
	return (
		positiveInteger(model.judgmentLimits?.batchSharp) ??
		positiveInteger(resolveCatalogPolicy(model).judgmentBatchSharp)
	);
}

/**
 * Path the model's deployment serves its judgment API under, below the request
 * base URL (`judgment-base-path` axis), or `undefined` when the wire's route
 * sits directly under it.
 */
export function resolveJudgmentBasePath(model: Model): string | undefined {
	const value = resolveCatalogPolicy(model).judgmentBasePath;
	return typeof value === "string" ? value : undefined;
}
