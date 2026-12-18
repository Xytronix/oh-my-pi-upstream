import { isExcludedModel } from "../compat/behavior";
import { providerEntry, seedModels } from "../compat/providers";
import type { Api, ModelSpec } from "../types";

/**
 * Remove models.dev rows that OMP cannot route successfully; the roster
 * policy lives in the `exclude-models` behavior rules.
 *
 * Generation and runtime refresh share this policy so a live catalog cannot
 * reintroduce selectors deliberately excluded from the bundled catalog.
 * A provider's own authored runner seed rows (`rules/providers/<id>.kdl` rows
 * whose API is one of the provider's `kind-apis`) win over that provider's
 * exclusions: a family exclusion such as `prefix="grok-voice-"` keeps
 * discovered ids out without dropping the seeded runner row. Chat seed rows
 * (e.g. retired Anthropic snapshots kept as price references) stay excluded.
 */
export function filterModelsDevCatalogRows<TApi extends Api>(models: readonly ModelSpec<TApi>[]): ModelSpec<TApi>[] {
	const runnerSeedIds = new Map<string, Set<string>>();
	const isRunnerSeed = (provider: string, id: string): boolean => {
		let ids = runnerSeedIds.get(provider);
		if (!ids) {
			const runnerApis = new Set<Api>(Object.values(providerEntry(provider)?.kindApis ?? {}));
			ids = new Set(seedModels(provider).flatMap(seed => (runnerApis.has(seed.api) ? [seed.id] : [])));
			runnerSeedIds.set(provider, ids);
		}
		return ids.has(id);
	};
	return models.filter(model => !isExcludedModel(model.provider, model.id) || isRunnerSeed(model.provider, model.id));
}
