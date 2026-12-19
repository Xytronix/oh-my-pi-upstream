/**
 * Typed accessors over the compiled catalog-provider entries
 * (`rules/providers/<id>.kdl`): default model, env keys, discovery flags, and
 * authored seed rows. `provider-models/descriptors.ts` pairs these with the
 * per-provider model-manager factories; the generator bundles seed rows per
 * each entry's `bundle` policy.
 */
import rules from "./rules.json";
import { type Api, type Model, modelKind, type ModelSpec } from "../types";
import type { CompiledProvider, EndpointKind } from "./types";

// The compiler validates nullable price legs before serializing unknownLegs.
const providers = rules.providers as Readonly<Record<string, CompiledProvider>>;

const EMPTY: readonly ModelSpec<Api>[] = [];

/** Every catalog provider entry keyed by id (sorted). */
export function providerEntries(): Readonly<Record<string, CompiledProvider>> {
	return providers;
}

/** One provider's catalog entry, or `undefined` for ids without one. */
export function providerEntry(provider: string): CompiledProvider | undefined {
	return providers[provider];
}

/** Whether an authoritative roster replaces this row. Most endpoints only enumerate chat models. */
export function isRosterManagedModel(model: Pick<Model, "kind" | "provider">): boolean {
	return modelKind(model) === "chat" || providerEntry(model.provider)?.dynamicRunnersAuthoritative === true;
}

/**
 * Provider ids declared as endpoint types (`endpoint-type` in
 * `providers/<id>.kdl`), keyed by id (sorted): the engines and gateways a
 * custom provider may name with models.yml `type`.
 */
export function endpointTypes(): Readonly<Record<string, EndpointKind>> {
	return rules.endpointTypes;
}

/** Engine names that share an endpoint type's wire, mapped to that type (`alias` under `endpoint-type`). */
export function endpointTypeAliases(): Readonly<Record<string, string>> {
	return rules.endpointTypeAliases;
}

/**
 * The provider's own managed API base URL when its compiled entry declares
 * one (`base-url` node in `providers/<id>.kdl`). Consumers that honor the
 * declared override env resolve it against {@link providerBaseUrlEnv}.
 */
export function providerBaseUrl(provider: string): string | undefined {
	return rules.providers[provider]?.baseUrl;
}

/** The override env var declared on a provider's `base-url` node, if any. */
export function providerBaseUrlEnv(provider: string): string | undefined {
	return rules.providers[provider]?.baseUrlEnv;
}

/**
 * The authored seed rows for one provider (empty when it has none). Rows are
 * the compiled JSON verbatim; callers that mutate must copy.
 */
export function seedModels<TApi extends Api = Api>(provider: string): readonly ModelSpec<TApi>[] {
	// Compile-time validated JSON; the only untyped edge is `thinking`/`compat`
	// arriving as resolved-key records rather than the spec interfaces.
	return (providers[provider]?.seed?.models ?? EMPTY) as unknown as readonly ModelSpec<TApi>[];
}

/** A provider declaring `native-transport-only`, and the built-in API that alone serves it. */
export interface NativeTransportOwner {
	provider: string;
	api: Api;
}

let nativeTransportOwners: ReadonlyMap<string, NativeTransportOwner> | undefined;

/**
 * The `native-transport-only` provider that owns `id`, when `id` is such a
 * provider or the built-in API it declares; `undefined` for every other id.
 */
export function nativeTransportOwner(id: string): NativeTransportOwner | undefined {
	if (!nativeTransportOwners) {
		const owners = new Map<string, NativeTransportOwner>();
		for (const entry of Object.values(rules.providers)) {
			if (entry.nativeTransportOnly === undefined) continue;
			const owner = { provider: entry.id, api: entry.nativeTransportOnly };
			owners.set(entry.id, owner);
			owners.set(entry.nativeTransportOnly, owner);
		}
		nativeTransportOwners = owners;
	}
	return nativeTransportOwners.get(id);
}
