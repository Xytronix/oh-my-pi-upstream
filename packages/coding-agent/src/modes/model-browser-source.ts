import {
	type Model,
	resolveModelServiceTier,
	type ServiceTier,
	type ServiceTierByFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import { loadModelPolicy } from "../config/model-policy";
import { findActiveModelPreset, getModelPresetNames, sessionModelPresetInEffect } from "../config/model-presets";
import { resolveModelRoleValue, rolePriorityDefaults } from "../config/model-resolver";
import { getKnownRoleIds, getRoleInfo } from "../config/model-roles";
import type { FastServiceTier } from "../config/service-tier";
import type { Settings } from "../config/settings";
import { describeModelCompactionPoint } from "../session/model-compaction-threshold";
import {
	cfgCycleOrder,
	cfgDisabledProviders,
	cfgModelProviderOrder,
	cfgModelRoleStorage,
} from "../config/model-settings";
import { cfgDefaultThinkingLevel, cfgRetryFallbackChains, cfgTiers } from "../session/settings";
import type { ModelRoleLookup } from "./view-model/overlays/model-browser";
import type { ModelHubSource, ModelRoleSelectionScope } from "./view-model/overlays/model-hub";

/**
 * Supply live model-overlay preferences, session defaults, roles, and service-tier resolution.
 * `sessionFastTiers` (the /models hub) exposes the session's live per-family tiers its `F` toggle
 * steps and the tier each model realizes (its fast marks).
 */
export function createModelBrowserSource(
	settings: Settings,
	getSessionDefault?: () => string | undefined,
	sessionServiceTier?: (model: Model) => ServiceTier | undefined,
	sessionFastTiers?: {
		readonly byFamily: () => ServiceTierByFamily;
		readonly realized: (model: Model) => FastServiceTier | undefined;
	},
): ModelHubSource {
	let scope: ModelRoleSelectionScope = "session";
	const scopeKeys = { global: {}, project: {} };
	const scopedRoleLookup: ModelRoleLookup = {
		getModelRole: role =>
			scope === "project"
				? (settings.getProjectModelRole(role) ?? settings.getGlobalModelRole(role))
				: source.getModelRole(role),
	};
	const source: ModelHubSource = {
		get revision() {
			return settings.revision;
		},
		// Derived-scope caches key on `preferences`: only Session resolves roles like the other session sources.
		get preferences() {
			return scope === "session" ? settings : scopeKeys[scope];
		},
		get selectionScope() {
			return scope;
		},
		setScope(value) {
			scope = value;
		},
		get defaultThinkingLevel() {
			return scope === "session"
				? cfgDefaultThinkingLevel.get(settings)
				: settings.getTrustedGlobal(cfgDefaultThinkingLevel);
		},
		get defaultThinkingLevelConfigured() {
			return settings.isConfigured(cfgDefaultThinkingLevel, scope === "session" ? "effective" : "global");
		},
		get modelProviderOrder() {
			return cfgModelProviderOrder.get(settings);
		},
		get knownRoleIds() {
			return getKnownRoleIds(settings, scope);
		},
		get mruOrder() {
			return settings.getStorage()?.getModelUsageOrder() ?? [];
		},
		get modelPerf() {
			return settings.getStorage()?.getModelPerf() ?? new Map();
		},
		serviceTierFor: model => {
			const tier = sessionServiceTier
				? sessionServiceTier(model)
				: resolveModelServiceTier(cfgTiers.get(settings), model);
			// Label only a tier the request carries as `service_tier`: that is what the
			// provider echoes back as the served tier, which keys the perf row.
			return shouldSendServiceTier(tier, model) ? tier : undefined;
		},
		get serviceTiers() {
			return sessionFastTiers?.byFamily();
		},
		...(sessionFastTiers ? { fastTierFor: sessionFastTiers.realized } : {}),
		getModelRoleFast: role =>
			scope === "global"
				? settings.getGlobalModelRoleFast(role)
				: scope === "project"
					? settings.getProjectModelRoleFast(role)
					: settings.getModelRoleFast(role),
		// Grants come from the operator's layers whatever the selected scope.
		get modelPolicy() {
			return loadModelPolicy(settings);
		},
		get disabledProviders() {
			return cfgDisabledProviders.get(settings);
		},
		get fallbackChains() {
			return scope === "project"
				? {}
				: scope === "global"
					? settings.getTrustedGlobal(cfgRetryFallbackChains)
					: cfgRetryFallbackChains.get(settings);
		},
		get modelRoleStorage() {
			// A session on a preset keeps role edits to itself (no persisted scope to pick).
			const storage = cfgModelRoleStorage.get(settings);
			return storage === "session" || sessionModelPresetInEffect(settings) ? "session" : storage;
		},
		get cycleOrder() {
			return scope === "project"
				? []
				: scope === "global"
					? settings.getTrustedGlobal(cfgCycleOrder)
					: cfgCycleOrder.get(settings);
		},
		getModelRole: role => {
			if (scope === "global") return settings.getGlobalModelRole(role);
			if (scope === "project") return settings.getProjectModelRole(role);
			return role === "default" && getSessionDefault ? getSessionDefault() : settings.getModelRole(role);
		},
		getRoleInfo: role => getRoleInfo(role, settings, scope),
		defaultRoleChain: role => rolePriorityDefaults(role),
		resolveRoleValue: (value, models, roleLookup) =>
			resolveModelRoleValue(value, models, { settings, roleLookup: roleLookup ?? scopedRoleLookup }),
		getModelPresets: () => ({ names: getModelPresetNames(settings), active: findActiveModelPreset(settings) }),
		compactionPointFor: model => describeModelCompactionPoint(settings, model),
	};
	return source;
}
