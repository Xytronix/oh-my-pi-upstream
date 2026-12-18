import { isBareIdReferenceProvider, pricingPeerFor } from "../compat/behavior";
import { isXaiOAuthSubscriptionReference } from "../identity/reference";
import { getBundledModel, getBundledModels, getBundledProviders } from "../models";
import { hasTokenPrice } from "../pricing";
import type { Api, Model, ModelCost, ModelSpec } from "../types";

/**
 * Priced card of the first peer row serving the exact id (or its declared
 * alias) under a provider's `pricing-peer` rule. Zero-cost peers are not a
 * pricing source.
 */
export function findPricingPeerCost(
	provider: string,
	modelId: string,
	find: (peerProvider: string, peerId: string) => Pick<Model<Api>, "cost"> | undefined,
): ModelCost | undefined {
	const peer = pricingPeerFor(provider, modelId);
	if (!peer) return undefined;
	for (const candidateId of peer.peerId !== modelId ? [peer.peerId, modelId] : [modelId]) {
		for (const peerProvider of peer.peers) {
			const cost = find(peerProvider, candidateId)?.cost;
			if (cost && hasTokenPrice(cost)) return { ...cost };
		}
	}
	return undefined;
}

/**
 * A `pricing-peer` provider's catalog rows are subscription seats that carry
 * no per-token price of their own, so a zero card there is a placeholder, not
 * a free rate: it takes the exact-id first-party rate, or is marked unknown
 * when no priced first-party row exists. An earlier unknown placeholder is
 * re-priced once a first-party rate appears. Other providers' cards pass through.
 */
export function subscriptionSeatCost(model: Pick<Model<Api>, "provider" | "id" | "cost">): ModelCost {
	if (hasTokenPrice(model.cost) || !pricingPeerFor(model.provider, model.id)) return model.cost;
	return (
		findPricingPeerCost(model.provider, model.id, (peerProvider, peerId) =>
			getBundledModel(peerProvider as Parameters<typeof getBundledModel>[0], peerId),
		) ?? (model.cost.unknown === true ? model.cost : { ...model.cost, unknown: true })
	);
}

/**
 * Project a built `Model` back to spec stage: `compat` becomes the verbatim
 * sparse override record (`compatConfig`), never the resolved view. Discovery
 * mappers spread these references into the specs they hand to the model
 * manager, which rebuilds via `buildModel`.
 */
export function toModelSpec<TApi extends Api>(model: Model<TApi>): ModelSpec<TApi> {
	const {
		compat: _compat,
		compatConfig,
		supportsComputerUse: _derivedComputerUse,
		supportsComputerUseConfig,
		...rest
	} = model;
	const spec: ModelSpec<TApi> = rest;
	// Unverified thinking is derived output too: references must not carry it to
	// another host as reasoning capability.
	if (model.thinking?.unverified) {
		spec.reasoning = undefined;
		spec.thinking = undefined;
	}
	if (supportsComputerUseConfig !== undefined) spec.supportsComputerUse = supportsComputerUseConfig;
	spec.compat = compatConfig;
	return spec;
}

export function createBundledReferenceMap<TApi extends Api>(
	provider: Parameters<typeof getBundledModels>[0],
): Map<string, ModelSpec<TApi>> {
	const references = new Map<string, ModelSpec<TApi>>();
	for (const model of getBundledModels(provider)) {
		const spec = toModelSpec(model as Model<TApi>);
		const cost = subscriptionSeatCost(spec);
		references.set(model.id, cost === spec.cost ? spec : { ...spec, cost });
	}
	return references;
}

type ProviderReferenceSource<TApi extends Api> = Map<string, ModelSpec<TApi>> | (() => Map<string, ModelSpec<TApi>>);

let globalReferences: Map<string, Model<Api>> | undefined;

function getGlobalReferences(): Map<string, Model<Api>> {
	if (globalReferences) {
		return globalReferences;
	}
	const references = new Map<string, Model<Api>>();
	for (const provider of getBundledProviders()) {
		for (const model of getBundledModels(provider as Parameters<typeof getBundledModels>[0])) {
			const candidate = model as Model<Api>;
			// Gateway-specific metadata must remain provider-local when proxy
			// discovery resolves references by bare model id.
			if (!isBareIdReferenceProvider(candidate.provider) || isXaiOAuthSubscriptionReference(candidate)) {
				continue;
			}
			const existing = references.get(candidate.id);
			if (!existing) {
				references.set(candidate.id, candidate);
			} else if (candidate.contextWindow !== existing.contextWindow) {
				if ((candidate.contextWindow ?? 0) > (existing.contextWindow ?? 0)) {
					references.set(candidate.id, candidate);
				}
			} else if (candidate.maxTokens !== existing.maxTokens) {
				if ((candidate.maxTokens ?? 0) > (existing.maxTokens ?? 0)) {
					references.set(candidate.id, candidate);
				}
			} else if (existing.provider !== "openai" && candidate.provider === "openai") {
				references.set(candidate.id, candidate);
			}
		}
	}
	globalReferences = references;
	return references;
}

export function createReferenceResolver<TApi extends Api>(
	providerReferenceSource: ProviderReferenceSource<TApi>,
): (modelId: string) => ModelSpec<TApi> | undefined {
	let lazyProviderReferences: Map<string, ModelSpec<TApi>> | undefined;
	const getProviderReferences =
		typeof providerReferenceSource === "function"
			? () => (lazyProviderReferences ??= providerReferenceSource())
			: () => providerReferenceSource;
	return (modelId: string) => {
		const providerRefs = getProviderReferences();
		const globalRefs = getGlobalReferences();
		const providerRef = providerRefs.get(modelId);
		if (providerRef) return providerRef;
		const globalRef = globalRefs.get(modelId);
		return globalRef ? toModelSpec(globalRef as Model<TApi>) : undefined;
	};
}
