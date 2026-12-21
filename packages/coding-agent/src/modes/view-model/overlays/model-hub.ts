import type { CredentialsApi, KeysApi, Model, ServiceTierByFamily } from "@oh-my-pi/pi-ai";
import {
	isJudgmentApi,
	type JudgmentApi,
	type NativeJudgeRouteDraft,
	validateNativeJudgeEndpointRoot,
} from "@oh-my-pi/pi-ai/judgment/native";
import type { ModelPolicy } from "../../../config/model-policy";
import type { FastServiceTier } from "../../../config/service-tier";
import { type ConfiguredThinkingLevel } from "../../../utils/render-utils";
import type { ModelBrowserRegistry, ModelBrowserSource } from "./model-browser";

/** A native route as the open Ctrl+R or Ctrl+N form would save it, sent by its Test route action (Ctrl+T). */
export interface NativeJudgeRouteTest {
	route: NativeJudgeRouteDraft;
	/** The catalog model Ctrl+R edits; absent for a Ctrl+N declaration. */
	model?: Model;
	/** The token typed into Ctrl+N's token step (with its Cloudflare account ID), not yet stored. */
	credential?: { token: string; accountId?: string };
}

/** Why `baseUrl` cannot be `api`'s native endpoint root for `requestModelId`; undefined when it can. */
export function nativeBaseUrlError(api: JudgmentApi, baseUrl: string, requestModelId?: string): string | undefined {
	try {
		validateNativeJudgeEndpointRoot(api, baseUrl, requestModelId);
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : "Enter a valid native API endpoint root.";
	}
}

/** Native Judge editor eligibility, independent of generic role/runtime compatibility. */
export function nativeJudgeEligibilityError(model: Model | undefined): string | undefined {
	if (!model)
		return "Judge selector does not resolve to a model. Add a native Judge model in Global, or clear/remove the entry.";
	if (!isJudgmentApi(model.api)) {
		return `Judge model ${model.provider}/${model.id} uses non-native API '${model.api}'. Set its native protocol and base URL with Ctrl+R in Global, or replace/clear it.`;
	}
	const error = nativeBaseUrlError(model.api, model.baseUrl, model.requestModelId ?? model.id);
	return error ? `${error} Edit the Judge route with Ctrl+R in Global.` : undefined;
}

/** Live preferences and selector operations the /models hub reads. */
export interface ModelHubSource extends ModelBrowserSource {
	readonly disabledProviders: readonly string[];
	readonly fallbackChains: Record<string, string[]>;
	/** Where role edits go: `session` while the session is on a model preset, else the configured storage. */
	readonly modelRoleStorage: "global" | "project" | "session";
	readonly cycleOrder: readonly string[];
	/** The settings layer the hub reads and writes: roles, fallbacks and the cycle. */
	readonly selectionScope: ModelRoleSelectionScope;
	setScope(scope: ModelRoleSelectionScope): void;
	/** Saved model presets (in switch order) and the one the current role setup matches; absent hosts have none. */
	getModelPresets?(): { names: readonly string[]; active: string | undefined };
	/** The session's live per-family service tiers (`/fast`, `/ultrafast`) that `F` steps; absent hosts take no `F`. */
	readonly serviceTiers?: ServiceTierByFamily;
	/** The fast tier a request to `model` realizes now (the statusline's mark); absent hosts show no fast marks. */
	fastTierFor?(model: Model): FastServiceTier | undefined;
	/** `role`'s `modelRoleFast` preference in the selected scope; undefined when that scope sets none. */
	getModelRoleFast?(role: string): boolean | undefined;
	/** The operator's model policy (grants from the Global and operator layers); absent hosts show no Task models. */
	readonly modelPolicy?: ModelPolicy;
}

/** Catalog capabilities the /models hub needs. */
export interface ModelHubRegistry extends ModelBrowserRegistry {
	readonly authStorage: { readonly keys: Pick<KeysApi, "source">; readonly credentials: Pick<CredentialsApi, "list"> };
	getDiscoverableProviders(): string[];
	getProviderDiscoveryState(provider: string):
		| {
				optional: boolean;
				status: "idle" | "ok" | "empty" | "cached" | "unavailable" | "unauthenticated";
				fetchedAt?: number;
				error?: string;
		  }
		| undefined;
	find(provider: string, id: string): Model | undefined;
	refreshIfStale(): Promise<boolean>;
	/** Follow discovered models as they land; returns the unsubscribe function. */
	onCatalogLanded(listener: () => void): () => void;
	refreshProvider(
		provider: string,
		strategy: "online",
		options?: { refreshCommandCredentials?: boolean; resetCooldowns?: boolean },
	): Promise<void>;
}

/** A `--models` scope entry (mirrors the session's scoped model list). */
export interface ScopedModelItem {
	model: Model;
	thinkingLevel?: string;
}

export type ModelRoleSelectionScope = "global" | "session" | "project";

export interface ModelHubCallbacks {
	/** Assign a role in the selected scope; Session default switches the active model. */
	onAssign: (
		model: Model,
		role: string,
		thinkingLevel: ConfiguredThinkingLevel | undefined,
		selector: string,
		scope: ModelRoleSelectionScope,
	) => void | boolean | Promise<void | boolean>;
	/** Clear a configured role back to auto-selection. */
	onUnassign: (role: string, scope: ModelRoleSelectionScope) => void | Promise<void>;
	/**
	 * Set (or clear, `undefined`) the live session fast tier of `model`'s family: `F` on a model row.
	 * `model` is the row's model, which may not be the active one; enabling re-arms the tier for it.
	 */
	onServiceTierChange?: (model: Model, tier: FastServiceTier | undefined) => void;
	/** Persist `role`'s `modelRoleFast` preference in the selected scope (`undefined` clears it): `F` on a role row. */
	onRoleFastChange?: (role: string, fast: boolean | undefined, scope: ModelRoleSelectionScope) => void;
	/** Persist a `retry.fallbackChains` entry — keyed by a role, `provider/model-id`, or `provider/*`; an empty chain clears the key. */
	onFallbackChainChange?: (
		role: string,
		chain: string[],
		scope: ModelRoleSelectionScope,
	) => void | boolean | Promise<void | boolean>;
	/**
	 * Persist one `modelPolicy.models` grant to the Global config, whatever the selected scope: grants come
	 * from the operator's layers only. `undefined` revokes it; `[]` allows the default effort only.
	 */
	onPolicyGrantChange?: (id: string, efforts: readonly string[] | undefined) => void | boolean;
	/** Add `id` to, or drop it from, the Global `modelPolicy.chainOnly` list. */
	onPolicyChainOnlyChange?: (id: string, chainOnly: boolean) => void | boolean;
	/** Save explicit Global native transport metadata without changing role assignments. */
	onSaveNativeRoute?: (model: Model, api: JudgmentApi, baseUrl: string) => Promise<Model>;
	/** Create Global route metadata only; assigning the new model is a separate action. */
	onCreateNativeJudgeRoute?: (draft: NativeJudgeRouteDraft) => Promise<Model>;
	/** Store a provider-owned secret separately from route metadata, preserving other credentials. */
	onSaveNativeJudgeCredential?: (model: Model, credential: { token: string; accountId?: string }) => Promise<void>;
	/**
	 * The key source a provider's requests use ahead of a stored API key (models.yml `apiKey`, an environment
	 * variable, a login), described for display; `undefined` when a token stored by Ctrl+N would be used.
	 */
	nativeJudgeKeySource?: (provider: string) => string | undefined;
	/**
	 * Send one test judgment through the drafted route (Ctrl+T from the endpoint step on) and describe the
	 * outcome; nothing is saved. `signal` aborts when the form closes or a newer test starts. A rejection shows
	 * as a failed test. Without it, the forms offer no Ctrl+T.
	 */
	onTestNativeRoute?: (test: NativeJudgeRouteTest, signal: AbortSignal) => Promise<{ ok: boolean; message: string }>;
	/** Locked provider activation: forward to the /login flow. */
	onLoginRequest?: (providerId: string, scope: ModelRoleSelectionScope) => void;
	/** Open a provider's `manage-url`, where the user turns its access on or off at the host. */
	onManageAccess?: (url: string) => void;
	/** Pick the mark a provider shows in Tern's pickers (`providerIcons.<id>` in models.yml). */
	onPickProviderIcon?: (providerId: string) => void;
	/** Returns the rebuilt `--models` scope for the hub to list; `undefined` keeps the current one. */
	onCatalogRefreshed?: (
		providerId?: string,
	) => ReadonlyArray<ScopedModelItem> | undefined | Promise<ReadonlyArray<ScopedModelItem> | undefined>;
	/** Save the current role assignments and default thinking level as a named model preset. */
	onSavePreset?: (name: string) => void;
	/**
	 * Apply a saved model preset (ctrl+←/→ or p/⇧P in the Roles view) and report
	 * the outcome itself. A switch that writes nothing (a refused preset) still
	 * advances the hub's preset cursor, so the next press moves past it.
	 */
	onSwitchPreset?: (name: string) => void | Promise<void>;
	/** Persist a new quick-switch cycle order (the ctrl+p role cycle). */
	onCycleOrderChange?: (order: string[], scope: ModelRoleSelectionScope) => void;
	/**
	 * Persist typed text as `model`'s own compaction limit: a token base the
	 * policy scales (`400k`), a fixed trigger (`f400k`), a percentage (`80%`), or
	 * empty to reset. Rejected input returns `{ kind: "error" }`; input that
	 * needs acknowledgement (one that opens the extended window) returns
	 * `{ kind: "confirm" }` until called again with the same text and
	 * `confirmed`. Either keeps the field open.
	 */
	onCompactionPointChange?: (
		model: Model,
		input: string,
		confirmed: boolean,
	) => CompactionPointChangeResult | undefined;
	/**
	 * One short line on where `model` would compact with the typed limit
	 * (`compacts at 340K · 85% of 400K base`), shown beside the field while
	 * typing; undefined for input that does not parse or fit.
	 */
	previewCompactionPoint?: (model: Model, input: string) => string | undefined;
	onCancel: () => void;
}

/** Why {@link ModelHubCallbacks.onCompactionPointChange} kept the field open. */
export type CompactionPointChangeResult = { kind: "error"; message: string } | { kind: "confirm"; message: string };

export interface ModelHubOptions {
	/** Preselect this provider's sidebar entry (e.g. when reopening after /login). */
	initialProviderId?: string;
	/** Preserve the selected scope only during an in-hub login round trip. */
	initialScope?: ModelRoleSelectionScope;
	/** `provider/id` of the session's model, marked current in the native picker. */
	currentSelector?: () => string | undefined;
}
