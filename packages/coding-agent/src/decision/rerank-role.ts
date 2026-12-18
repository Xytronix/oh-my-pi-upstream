/**
 * The `rerank` model role: one relevance-ordering call to a rerank model
 * (Cohere/Voyage-style `/rerank`) for consumers whose candidates are long
 * texts (skills, retrieved passages). Judges ask one question per candidate
 * and drift toward position bias as candidate texts grow; a reranker scores
 * every candidate against the query in one request.
 *
 * Only an explicitly configured `modelRoles.rerank` runs. Every failure, an
 * unset role, and a privacy mode that keeps context local return `undefined`
 * so the caller keeps its judge path.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { rerank } from "@oh-my-pi/pi-ai/rerank";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { journalJudgmentUsage } from "../judgment";
import type { ModelUsageLedger } from "../session/model-usage-journal";
import type { DecisionEntryContext } from "./index";
import { resolvePrivacyMode } from "./resolve";

export const RERANK_ROLE = "rerank";

export interface RoleRerankRequest {
	settings: Settings;
	registry: ModelRegistry | undefined;
	sessionId: string;
	/** Ledger purpose of the call (`skills`, `rerank`, …). */
	purpose: string;
	query: string;
	documents: readonly string[];
	signal?: AbortSignal;
	/** Usage ledger each billed rerank call is journaled to; a decision log sink qualifies. */
	sink?: Partial<ModelUsageLedger>;
	costGate?: DecisionEntryContext["costGate"];
}

export interface RoleRerankRanking {
	/** Every document index exactly once, most relevant first. */
	order: number[];
	/** Relevance score per document index. */
	scores: number[];
	/** `provider/id` of the model that answered. */
	model: string;
}

/** Whether `modelRoles.rerank` names a model; an unset role never resolves a default. */
export function isRerankRoleConfigured(settings: Settings): boolean {
	return Boolean(settings.getModelRole(RERANK_ROLE)?.trim());
}

/** Validates a full ranking: each index once, in range, with a finite score. */
export function completeRanking(
	results: ReadonlyArray<{ index: number; relevanceScore: number }>,
	count: number,
): Omit<RoleRerankRanking, "model"> | undefined {
	if (results.length !== count) return undefined;
	const seen = new Set<number>();
	const scores: number[] = Array.from({ length: count }, () => 0);
	for (const { index, relevanceScore } of results) {
		if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index)) return undefined;
		if (!Number.isFinite(relevanceScore)) return undefined;
		seen.add(index);
		scores[index] = relevanceScore;
	}
	const order = Array.from(scores.keys()).sort((a, b) => scores[b] - scores[a] || a - b);
	return { order, scores };
}

/**
 * Rank `documents` against `query` with the `rerank` role chain, trying each
 * configured candidate in order. `undefined` when the role is unset, privacy
 * forbids sending context, or no candidate returned a complete ranking.
 */
export async function rerankWithRole(request: RoleRerankRequest): Promise<RoleRerankRanking | undefined> {
	const { settings, registry } = request;
	if (!registry || request.documents.length === 0 || !isRerankRoleConfigured(settings)) return undefined;
	const chain = resolveRoleChain(RERANK_ROLE, settings, roleCandidatePool(RERANK_ROLE, settings, registry));
	return rerankWithModels(
		chain.map(entry => entry.model),
		request,
	);
}

/**
 * Rank `documents` against `query` with the first of `models` that has a key and returns a complete ranking,
 * journaling each billed call under the `rerank` role. `undefined` when privacy forbids sending context or no
 * model returned a complete ranking.
 */
export async function rerankWithModels(
	models: readonly Model<Api>[],
	request: RoleRerankRequest,
): Promise<RoleRerankRanking | undefined> {
	const { settings, registry, documents, signal } = request;
	if (!registry || documents.length === 0 || models.length === 0) return undefined;
	const privacy = resolvePrivacyMode(settings);
	if (privacy === "local-only" || privacy === "no-network") return undefined;
	const onUsage = journalJudgmentUsage(request.sink);
	for (const model of models) {
		if (signal?.aborted || request.costGate?.check()) return undefined;
		const started = performance.now();
		try {
			const apiKey = await registry.getApiKey(model, request.sessionId, { signal });
			if (!apiKey) continue;
			const answer = await rerank(model, { query: request.query, documents: [...documents] }, { apiKey, signal });
			request.costGate?.record(answer.usage.cost.total);
			onUsage?.({
				purpose: request.purpose,
				role: RERANK_ROLE,
				api: model.api,
				provider: model.provider,
				model: model.id,
				responseModel: answer.model,
				usage: answer.usage,
				stopReason: "stop",
				duration: performance.now() - started,
			});
			const ranking = completeRanking(answer.results, documents.length);
			if (ranking) return { ...ranking, model: `${model.provider}/${model.id}` };
			logger.debug("rerank role: incomplete ranking", { model: `${model.provider}/${model.id}` });
		} catch (error) {
			if (signal?.aborted) return undefined;
			logger.debug("rerank role: candidate failed", {
				model: `${model.provider}/${model.id}`,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return undefined;
}
