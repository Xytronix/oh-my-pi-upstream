import { type Agent, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type {
	InferenceSessionContext,
	Model,
	ProviderSessionState,
	ServiceTier,
	ServiceTierByFamily,
	ServiceTierFamily,
} from "@oh-my-pi/pi-ai";
import {
	Effort,
	anthropicForcesFastMode,
	realizesPriorityServiceTier,
	resolveModelServiceTier,
	serviceTierFamily,
	shouldSendServiceTier,
} from "@oh-my-pi/pi-ai";
import {
	clearAnthropicFastModeFallback,
	isAnthropicFastModeFallbackDisabled,
} from "@oh-my-pi/pi-ai/providers/anthropic-state";
import { isFireworksFastModelId } from "@oh-my-pi/pi-catalog/fireworks-model-id";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSelectableEfforts, minimumSupportedEffort } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelsAreEqual, routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import { classifyDifficulty } from "../auto-thinking/classifier";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	disabledProviderIds,
	filterAvailableModelsByEnabledPatterns,
	findScopedModelIndex,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	pickDefaultAvailableModel,
	resolveCliModel,
	type ResolvedModelRoleValue,
	resolveImplicitDefaultRole,
	resolveModelOverride,
	resolveModelRoleValue,
} from "../config/model-resolver";
import { getKnownRoleIds } from "../config/model-roles";
import {
	type FastServiceTier,
	MODEL_SPEED_TIERS,
	type ModelSpeed,
	realizesServiceTierSetting,
	serviceTierSettingToTier,
	supportedModelSpeeds,
	withRoleFastTier,
} from "../config/service-tier";
import type { Settings } from "../config/settings";
import { resolveFeatureConfig } from "../decision";
import { cfgDecisionTurnTriageMode } from "../decision/settings";
import { isTurnTriageBypass, type TurnTriageContext } from "../decision/turn-triage";
import { containsMagicKeyword } from "./magic-keywords";
import type { ModelRoleLookup } from "../modes/view-model/overlays/model-browser";
import type { MagicKeywordId } from "../modes/magic-keywords";
import {
	AUTO_THINKING,
	automaticThinkingLevel,
	clampAutoThinkingEffort,
	clampThinkingLevelToCeiling,
	parseConfiguredThinkingLevel,
	effortCeilingFor,
	modelSupportsEffortCeiling,
	resolveProvisionalAutoLevel,
	resolveTaskEffortLevel,
	resolveThinkingLevelForModel,
	shouldDisableReasoning,
	takesPerMessageEffort,
	type ThinkingLevelCeiling,
	toReasoningEffort,
} from "../thinking/levels";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import type { AgentKindModelChange } from "./agent-session-handle";
import type { ModelCycleResult, ResolvedRoleModel, RoleModelCycle, RoleModelCycleResult } from "./agent-session-types";
import { formatRoleModelValue, resolveRoleModelFull } from "./role-models";
import { EPHEMERAL_MODEL_CHANGE_ROLE, PREWALK_MODEL_CHANGE_ROLE, TEMPORARY_MODEL_CHANGE_ROLE } from "./session-entries";
import type { SessionManager } from "./session-manager";

import { cfgDefaultThinkingLevel, cfgProvidersFireworksTier, cfgTiers } from "./settings";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";

/**
 * First configured role that resolves to `model` among `availableModels` and carries a thinking
 * selector: its explicit suffix, or `auto` for a bare `default` role under a global `auto` preference.
 * What a temporary picker applies when it selects that model.
 */
export function roleThinkingForModel(
	settings: Settings,
	availableModels: Model[],
	model: Model,
): { role: string; level: ConfiguredThinkingLevel } | undefined {
	if (availableModels.length === 0) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	for (const role of getKnownRoleIds(settings)) {
		const roleValue = settings.getModelRole(role);
		if (!roleValue) continue;
		const resolved = resolveModelRoleValue(roleValue, availableModels, { settings, matchPreferences });
		if (!resolved.model || !modelsAreEqual(resolved.model, model)) continue;
		if (resolved.explicitThinkingLevel && resolved.thinkingLevel !== undefined)
			return { role, level: resolved.thinkingLevel };
		// A bare default selector can still inherit `auto` from the global
		// thinking preference; a suffix-only scan would miss that configuration.
		if (role === "default" && parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(settings)) === AUTO_THINKING)
			return { role, level: AUTO_THINKING };
	}
	return undefined;
}

/** Thinking selector of {@link roleThinkingForModel}. */
export function roleThinkingLevelForModel(
	settings: Settings,
	availableModels: Model[],
	model: Model,
): ConfiguredThinkingLevel | undefined {
	return roleThinkingForModel(settings, availableModels, model)?.level;
}

/**
 * Role-model cycle in `roleOrder` for a session running `currentModel` whose
 * newest recorded model change used `lastRole`; see {@link ModelControls.getRoleModelCycle}.
 * `accepts` drops resolved models the session cannot switch to.
 */
export function resolveRoleModelCycle(
	settings: Settings,
	availableModels: Model[],
	currentModel: Model | undefined,
	lastRole: string | undefined,
	roleOrder: readonly string[],
	accepts?: (model: Model) => boolean,
): RoleModelCycle | undefined {
	if (availableModels.length === 0 || !currentModel) return undefined;
	const matchPreferences = getModelMatchPreferences(settings);
	const models: ResolvedRoleModel[] = [];
	for (const role of roleOrder) {
		const configuredRole = settings.getModelRole(role);
		const resolved =
			role === "default" && !configuredRole
				? resolveImplicitDefaultRole(currentModel, availableModels, matchPreferences)
				: resolveModelRoleValue(configuredRole, availableModels, { settings, matchPreferences });
		if (!resolved.model || (accepts && !accepts(resolved.model))) continue;
		models.push({
			role,
			model: resolved.model,
			thinkingLevel: resolved.thinkingLevel,
			explicitThinkingLevel: resolved.explicitThinkingLevel,
		});
	}
	if (models.length === 0) return undefined;

	// Trust the recorded role only while its resolved model still IS the
	// active model. A model switch through another surface (alt+m, retry
	// fallback, /model) or a role re-configuration leaves the recorded role
	// pointing at a model the session no longer runs; cycling from that
	// stale slot lands on the wrong neighbor and reads as a skipped entry.
	let currentIndex = lastRole ? models.findIndex(entry => entry.role === lastRole) : -1;
	if (currentIndex !== -1 && !routedModelsAreEqual(models[currentIndex].model, currentModel)) {
		currentIndex = -1;
	}
	if (currentIndex === -1) {
		currentIndex = models.findIndex(entry => routedModelsAreEqual(entry.model, currentModel));
	}
	if (currentIndex === -1) currentIndex = 0;
	return { models, currentIndex };
}

/**
 * Effective wire service tier for a request to `model` under the per-family
 * `tiers`. Fireworks models take the Priority serving path only when the
 * Providers › Fireworks Tier setting is `"priority"` (and never for `-fast`
 * variants, whose Fast serving path is mutually exclusive with Priority).
 */
export function serviceTierForModel(
	settings: Settings,
	model: Model,
	tiers: ServiceTierByFamily,
): ServiceTier | undefined {
	if (model.provider === "fireworks") {
		return cfgProvidersFireworksTier.get(settings) === "priority" && !isFireworksFastModelId(model.id)
			? "priority"
			: undefined;
	}
	return resolveModelServiceTier(tiers, model);
}

/** Capabilities borrowed from the owning AgentSession. */
export interface ModelControlsHost {
	agent: Agent;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionManager: SessionManager;
	providerSessionState: Map<string, ProviderSessionState>;
	assertDispatchModel?: (model: Model) => void;
	model(): Model | undefined;
	sessionId(): string;
	getInferenceSessionContext?(): Promise<InferenceSessionContext>;
	promptGeneration(): number;
	/** Makes the new model's request head current after a switch (see `SessionTools.reconcileHead`). */
	reconcileHead(): Promise<void>;
	setModelWithProviderSessionReset(model: Model, selection?: "explicit" | "automatic"): Promise<void>;
	clearActiveRetryFallback(): void;
	/** Called before a thinking change lands; the next model call decides whether the inherited prompt-cache key still fits. */
	notePromptShapeChanging(): void;
	magicKeywordEnabled(keyword: MagicKeywordId): boolean;
	emit(event: AgentSessionEvent): void;
	emitSessionEvent(event: AgentSessionEvent): Promise<void>;
	/** Surfaces a restore fallback the user did not ask for (configured default unavailable). */
	emitNotice(level: "info" | "warning" | "error", message: string, source?: string): void;
}

export type ModelSwitchEffortReason =
	| "explicit-suffix"
	| "matching-role"
	| "model-default"
	| "clamped"
	| "auto"
	| "unchanged";

export interface ModelSwitchEffortOptions {
	/**
	 * Resolve an omitted selector through the first configured role carrying an
	 * explicit effort suffix. This preserves quick-switch role inheritance.
	 */
	matchingRole?: boolean;
	/** Attribute an explicit requested effort to the selected role. */
	source?: "explicit-suffix" | "matching-role";
	/** Role name used when the caller already resolved a role entry. */
	role?: string;
}

export interface ModelSwitchEffortResolution {
	effort: ThinkingLevel | undefined;
	configured: ConfiguredThinkingLevel | undefined;
	reason: ModelSwitchEffortReason;
	/** The role whose explicit suffix supplied the requested effort, if any. */
	role?: string;
	/** Whether the target can change effort without changing its cache-stable request prefix. */
	cacheStable: boolean;
}

/** True for provider mechanisms that carry a mid-thread effort change separately from the prefix. */
export function modelSupportsCacheStableEffort(model: Model): boolean {
	const compat = model.compat;
	if (!compat) return false;
	return (
		("supportsPerMessageEffort" in compat && compat.supportsPerMessageEffort === true) ||
		("supportsConfigurationUpdate" in compat && compat.supportsConfigurationUpdate === true)
	);
}

/** Owns model selection, thinking effort, role cycling, and service tiers. */
export class ModelControls {
	readonly #host: ModelControlsHost;
	#scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
	#thinkingLevel: ThinkingLevel | undefined;
	/** Hard per-session effort ceiling an SDK caller set (one level, or one per model); recovery paths re-clamp to it. */
	readonly #thinkingLevelCeiling: ThinkingLevelCeiling | undefined;
	/** Exact spawn effort preserved across silent model/thinking reapplication. */
	readonly #requiredThinkingLevel: Effort | undefined;
	#autoThinking = false;
	#autoResolvedLevel: Effort | undefined;
	#serviceTierByFamily: ServiceTierByFamily;
	/** Families whose latest turn ran without its tier because the serving account does not offer it. */
	#withheldTierFamilies = new Set<ServiceTierFamily>();

	constructor(
		host: ModelControlsHost,
		options: {
			scopedModels?: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>;
			thinkingLevel?: ConfiguredThinkingLevel;
			thinkingLevelCeiling?: ThinkingLevelCeiling;
			requiredThinkingLevel?: Effort;
			serviceTierByFamily?: ServiceTierByFamily;
		},
	) {
		this.#host = host;
		this.#scopedModels = options.scopedModels ?? [];
		this.#serviceTierByFamily = options.serviceTierByFamily ?? {};
		this.#thinkingLevelCeiling = options.thinkingLevelCeiling;
		this.#requiredThinkingLevel = options.requiredThinkingLevel;
		this.restoreThinkingLevel(options.thinkingLevel);
	}

	get #model(): Model | undefined {
		return this.#host.model();
	}

	/** Effective metadata-clamped thinking level applied to the agent. */
	get thinkingLevel(): ThinkingLevel | undefined {
		return this.#thinkingLevel;
	}

	/** Hard per-session effort ceiling on `model`; every thinking-level change is clamped to the active model's. */
	thinkingLevelCeilingFor(model: Model | undefined): Effort | undefined {
		return effortCeilingFor(this.#thinkingLevelCeiling, model);
	}

	/** Exact spawn effort preserved across silent model/thinking reapplication. */
	get requiredThinkingLevel(): Effort | undefined {
		return this.#requiredThinkingLevel;
	}

	/** Configured selector, preserving `auto` while classification is active. */
	configuredThinkingLevel(): ConfiguredThinkingLevel | undefined {
		return this.#autoThinking ? AUTO_THINKING : this.#thinkingLevel;
	}

	/** Whether per-turn automatic thinking classification is enabled. */
	get isAutoThinking(): boolean {
		return this.#autoThinking;
	}

	/** Last concrete effort selected by automatic classification. */
	get autoResolvedThinkingLevel(): Effort | undefined {
		return this.#autoResolvedLevel;
	}

	/** Models explicitly scoped to the session's cycle command, minus currently disabled providers. */
	get scopedModels(): ReadonlyArray<{ model: Model; thinkingLevel?: ThinkingLevel }> {
		const disabledProviders = cfgDisabledProviders.get(this.#host.settings);
		if (disabledProviders.length === 0) return this.#scopedModels;
		return this.#scopedModels.filter(scoped => !disabledProviders.includes(scoped.model.provider));
	}

	/**
	 * Replace the Ctrl+P cycle scope. Startup resolves the scope before background
	 * provider discovery runs; the CLI re-pushes the fuller list here once discovery
	 * completes so a newly-discovered `enabledModels` model joins the cycle and the
	 * scoped `/models` picker (issue #9220).
	 */
	setScopedModels(scopedModels: Array<{ model: Model; thinkingLevel?: ThinkingLevel }>): void {
		this.#scopedModels = scopedModels;
	}

	/** Live per-provider-family service-tier selection. */
	get serviceTierByFamily(): ServiceTierByFamily {
		return this.#serviceTierByFamily;
	}

	/** Restores thinking state from a transcript without persisting a new entry. */
	restoreThinkingLevel(level: ConfiguredThinkingLevel | undefined): void {
		if (this.#requiredThinkingLevel !== undefined) {
			this.#autoThinking = false;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = this.#requiredThinkingLevel;
			this.#applyThinkingLevelToAgent(this.#thinkingLevel);
			return;
		}
		this.#autoThinking = level === AUTO_THINKING;
		this.#autoResolvedLevel = undefined;
		this.#thinkingLevel =
			level === AUTO_THINKING
				? clampThinkingLevelToCeiling(
						this.#model,
						resolveProvisionalAutoLevel(this.#model),
						this.thinkingLevelCeilingFor(this.#model),
					)
				: resolveThinkingLevelForModel(
						this.#model,
						clampThinkingLevelToCeiling(this.#model, level, this.thinkingLevelCeilingFor(this.#model)),
					);
		this.#applyThinkingLevelToAgent(this.#thinkingLevel);
	}

	/** Restores an exact thinking snapshot after a failed session switch. */
	restoreThinkingSnapshot(level: ThinkingLevel | undefined, auto: boolean, resolved: Effort | undefined): void {
		this.#thinkingLevel = level;
		this.#autoThinking = auto;
		this.#autoResolvedLevel = resolved;
		this.#applyThinkingLevelToAgent(level);
	}

	/** Restores service tiers without persisting a duplicate transcript entry. */
	restoreServiceTiers(tiers: ServiceTierByFamily): void {
		this.#serviceTierByFamily = tiers;
	}
	resolveRoleModel(role: string): Model | undefined {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model)
			.model;
	}

	resolveRoleModelWithThinking(role: string): ResolvedModelRoleValue {
		return resolveRoleModelFull(this.#host.settings, role, this.#host.modelRegistry.getAvailable(), this.#model);
	}

	resolveTemporaryModelThinkingLevel(model: Model): ConfiguredThinkingLevel | undefined {
		return roleThinkingLevelForModel(this.#host.settings, this.#host.modelRegistry.getAvailable(), model);
	}

	/**
	 * Preview the effective effort a model switch will apply without mutating
	 * model, agent, settings, or session history.
	 */
	resolveModelSwitchEffort(
		model: Model,
		requested?: ConfiguredThinkingLevel,
		options?: ModelSwitchEffortOptions,
	): ModelSwitchEffortResolution {
		const current = this.#thinkingLevel;
		let configured = requested;
		let source = options?.source;
		let role = options?.role;
		if (this.#requiredThinkingLevel !== undefined) {
			configured = this.#requiredThinkingLevel;
		} else if (configured === undefined && (options?.matchingRole ?? requested === undefined)) {
			const matchingRole = roleThinkingForModel(this.#host.settings, this.#host.modelRegistry.getAvailable(), model);
			if (matchingRole) {
				configured = matchingRole.level;
				source = source ?? "matching-role";
				role = role ?? matchingRole.role;
			}
		}

		let effort: ThinkingLevel | undefined;
		let reason: Exclude<ModelSwitchEffortReason, "unchanged"> = "model-default";
		if (configured === AUTO_THINKING) {
			effort = clampThinkingLevelToCeiling(
				model,
				resolveProvisionalAutoLevel(model),
				this.thinkingLevelCeilingFor(model),
			);
			reason = source === "matching-role" ? "matching-role" : "auto";
		} else if (configured === ThinkingLevel.Inherit) {
			effort = undefined;
			reason = source ?? "explicit-suffix";
		} else if (configured !== undefined) {
			const clamped = clampThinkingLevelToCeiling(model, configured, this.thinkingLevelCeilingFor(model));
			effort = resolveThinkingLevelForModel(model, clamped);
			reason = effort === configured ? (source ?? "explicit-suffix") : "clamped";
		} else if (this.#autoThinking) {
			configured = AUTO_THINKING;
			effort = clampThinkingLevelToCeiling(
				model,
				resolveProvisionalAutoLevel(model),
				this.thinkingLevelCeilingFor(model),
			);
			reason = "auto";
		} else if (current !== undefined) {
			// Nothing configured this model's effort, so the tier the user is
			// working at wins over the catalog default: a switch is a model
			// change, not a request to re-pick how hard to think.
			configured = current;
			const clamped = clampThinkingLevelToCeiling(model, current, this.thinkingLevelCeilingFor(model));
			effort = resolveThinkingLevelForModel(model, clamped);
			reason = "clamped";
		} else if (model.thinking?.defaultLevel !== undefined) {
			configured = model.thinking.defaultLevel;
			const clamped = clampThinkingLevelToCeiling(model, configured, this.thinkingLevelCeilingFor(model));
			effort = resolveThinkingLevelForModel(model, clamped);
			reason = effort === configured ? "model-default" : "clamped";
		}

		return {
			effort,
			configured,
			reason: effort === current ? "unchanged" : reason,
			role,
			cacheStable: modelSupportsCacheStableEffort(model),
		};
	}

	async setModel(
		model: Model,
		role: string = "default",
		options?: {
			selector?: string;
			thinkingLevel?: ConfiguredThinkingLevel;
			persist?: boolean;
			/** A role-driven switch: apply `role`'s `modelRoleFast` preference (see {@link applyRoleFastMode}). */
			applyRoleFast?: boolean;
		},
	): Promise<{ switched: boolean }> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		this.#host.modelRegistry.assertModelUsageAvailable(model);
		const targetModel = await this.#host.modelRegistry.refreshSelectedModelMetadata(model);
		this.#host.modelRegistry.assertModelUsageAvailable(targetModel);
		if (this.#requiredThinkingLevel !== undefined) {
			resolveTaskEffortLevel(targetModel, this.#requiredThinkingLevel, this.thinkingLevelCeilingFor(targetModel));
		}
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(targetModel), role);
		if (options?.applyRoleFast) this.applyRoleFastMode(role);
		if (options?.persist) {
			this.#host.settings.setModelRole(
				role,
				formatRoleModelValue(
					this.#host.settings,
					this.#host.modelRegistry,
					role,
					targetModel,
					options.selector,
					options.thinkingLevel,
				),
			);
		}
		this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);

		const requestedThinking = options?.thinkingLevel === ThinkingLevel.Inherit ? undefined : options?.thinkingLevel;
		const thinkingResolution = this.resolveModelSwitchEffort(targetModel, requestedThinking, {
			matchingRole: false,
		});
		this.setThinkingLevel(thinkingResolution.configured);
		await this.#host.reconcileHead();
		return { switched: true };
	}

	/**
	 * Set model temporarily (for this session only).
	 * Validates that a credential source is configured (synchronously, without
	 * refreshing OAuth or running command-backed key programs), saves to session
	 * log but NOT to settings. A model whose usage is exhausted is refused unless
	 * `allowExhaustedUsage` marks the call as the user's explicit pick.
	 * @throws Error if no API key available for the model
	 */
	async setModelTemporary(
		model: Model,
		thinkingLevel?: ConfiguredThinkingLevel,
		options?: { ephemeral?: boolean; prewalk?: boolean; allowExhaustedUsage?: boolean; metadataResolved?: boolean },
		selection: "explicit" | "automatic" = "explicit",
		isCurrent?: () => boolean,
	): Promise<boolean> {
		if (!this.#host.modelRegistry.hasConfiguredAuth(model)) {
			throw new Error(`No API key for ${model.provider}/${model.id}`);
		}
		const checkUsage = !options?.allowExhaustedUsage;
		if (checkUsage) this.#host.modelRegistry.assertModelUsageAvailable(model);
		// A caller that loaded the metadata ahead of time (auto-prewalk, while its judge ran) skips the second probe.
		const targetModel = options?.metadataResolved
			? model
			: await this.#host.modelRegistry.refreshSelectedModelMetadata(model);
		if (isCurrent?.() === false) return false;
		if (checkUsage) this.#host.modelRegistry.assertModelUsageAvailable(targetModel);
		if (this.#requiredThinkingLevel !== undefined) {
			resolveTaskEffortLevel(targetModel, this.#requiredThinkingLevel, this.thinkingLevelCeilingFor(targetModel));
		}

		const thinkingResolution = this.resolveModelSwitchEffort(targetModel, thinkingLevel, {
			matchingRole: false,
		});
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(targetModel, selection);
		// Identity, not object equality: the agent's resolver and metadata rebinds swap in refitted rows of the
		// same model. Only a different model means another selection replaced this one during reconciliation.
		const landed = routedModelsAreEqual(this.#model, targetModel);
		if (landed) {
			this.#host.sessionManager.appendModelChange(
				formatModelStringWithRouting(targetModel),
				options?.prewalk
					? PREWALK_MODEL_CHANGE_ROLE
					: options?.ephemeral
						? EPHEMERAL_MODEL_CHANGE_ROLE
						: TEMPORARY_MODEL_CHANGE_ROLE,
			);
			this.#host.settings.getStorage()?.recordModelUsage(`${targetModel.provider}/${targetModel.id}`);
		}

		// A user selection during the switch owns effort, even on the same model.
		if (isCurrent?.() === false || !landed) {
			this.#reapplyThinkingLevel();
		} else {
			this.setThinkingLevel(thinkingResolution.configured);
		}
		await this.#host.reconcileHead();
		return isCurrent?.() !== false && landed;
	}

	/**
	 * `/new`'s model: switch back to the default role's model, or keep the current model when no default
	 * role is configured or it cannot be restored. Records the model in the fresh transcript under the role
	 * it now runs as (`outgoingRole` for a kept model) and returns that role.
	 */
	async resetForNewSession(outgoingRole: string): Promise<string> {
		this.#host.clearActiveRetryFallback();
		let role = outgoingRole;
		if (this.#host.settings.getModelRole("default")) {
			const resolved = resolveCliModel({
				cliModel: "@default",
				modelRegistry: this.#host.modelRegistry,
				settings: this.#host.settings,
				preferences: getModelMatchPreferences(this.#host.settings),
			});
			if (
				resolved.model &&
				!cfgDisabledProviders.get(this.#host.settings).includes(resolved.model.provider) &&
				this.getAvailableModels().some(candidate => modelsAreEqual(candidate, resolved.model)) &&
				(this.#scopedModels.length === 0 ||
					this.#scopedModels.some(entry => modelsAreEqual(entry.model, resolved.model))) &&
				this.#host.modelRegistry.hasConfiguredAuth(resolved.model)
			) {
				const model = await this.#host.modelRegistry.refreshSelectedModelMetadata(resolved.model);
				if (this.#requiredThinkingLevel !== undefined) {
					resolveTaskEffortLevel(model, this.#requiredThinkingLevel, this.thinkingLevelCeilingFor(model));
				}
				await this.#host.setModelWithProviderSessionReset(model);
				this.restoreThinkingLevel(
					resolved.thinkingLevel ??
						model.thinking?.defaultLevel ??
						parseConfiguredThinkingLevel(cfgDefaultThinkingLevel.get(this.#host.settings)),
				);
				role = "default";
			} else {
				this.#host.emitNotice(
					"warning",
					"Could not restore the configured default model; keeping the current model.",
					"model",
				);
			}
		}
		const model = this.#model;
		if (model)
			this.#host.sessionManager.appendModelChange(
				formatModelStringWithRouting(model),
				role === "default" ? undefined : role,
			);
		await this.#host.reconcileHead();
		return role;
	}

	/** Select the first usable configured model for an authorized agent kind. */
	async selectAgentModel(change: AgentKindModelChange, isCurrent: () => boolean): Promise<void> {
		const { settings, modelRegistry, assertDispatchModel } = this.#host;
		const offline = cfgOffline.get(settings);
		const provider = this.#model?.provider;
		const disabled = disabledProviderIds(settings);
		const models = modelRegistry.getAvailable().filter(model => {
			if (disabled.has(model.provider) || (offline && model.provider !== provider)) return false;
			const ceiling = this.thinkingLevelCeilingFor(model);
			return ceiling === undefined || modelSupportsEffortCeiling(model, ceiling);
		});
		const lookup = { getAvailable: () => models };
		let refused: unknown;
		for (const pattern of change.patterns) {
			const selection = resolveModelOverride([pattern], lookup, settings);
			if (!selection.model) continue;
			try {
				assertDispatchModel?.(selection.model);
			} catch (error) {
				refused ??= error;
				continue;
			}
			const level =
				change.thinkingLevel ??
				(selection.explicitThinkingLevel ? selection.thinkingLevel : change.defaultThinkingLevel);
			if (!(await this.setModelTemporary(selection.model, level, undefined, "explicit", isCurrent))) {
				throw new Error("Agent model change was superseded.");
			}
			return;
		}
		if (refused) throw refused;
		throw new Error(`Agent kind "${change.kind}" has no available model for this session.`);
	}

	/**
	 * Cycle to next/previous model.
	 * Uses scoped models (from --models flag) if available, otherwise all available models.
	 * @param direction - "forward" (default) or "backward"
	 * @returns The new model info, or undefined if only one model available
	 */
	async cycleModel(direction: "forward" | "backward" = "forward"): Promise<ModelCycleResult | undefined> {
		if (this.scopedModels.length > 0) {
			return this.#cycleScopedModel(direction);
		}
		return this.#cycleAvailableModel(direction);
	}

	/**
	 * Resolve the configured role models in the given order plus the index of
	 * the currently active one. Roles that have no configured model, or whose
	 * configured model is not currently available, are skipped. The `default`
	 * role falls back to the active model when no explicit assignment exists.
	 *
	 * Returns `undefined` only when there is no current model or no available
	 * models at all; an empty `models` array is never returned (callers should
	 * still guard on `models.length`).
	 */
	getRoleModelCycle(roleOrder: readonly string[]): RoleModelCycle | undefined {
		const availableModels = this.#host.modelRegistry.getAvailable();
		if (availableModels.length === 0 || !this.#model) return undefined;
		const requiredThinkingLevel = this.#requiredThinkingLevel;
		return resolveRoleModelCycle(
			this.#host.settings,
			availableModels,
			this.#model,
			this.#host.sessionManager.getLastModelChangeRole(),
			roleOrder,
			model =>
				this.#host.modelRegistry.isModelUsageAvailable(model) &&
				(requiredThinkingLevel === undefined || getSelectableEfforts(model).includes(requiredThinkingLevel)),
		);
	}

	/**
	 * Apply a resolved role model as the active model without changing global
	 * settings. Shared with role cycling and the plan-approval model slider.
	 */
	async applyRoleModel(entry: ResolvedRoleModel): Promise<void> {
		const thinkingResolution =
			entry.explicitThinkingLevel && entry.thinkingLevel !== undefined
				? this.resolveModelSwitchEffort(entry.model, entry.thinkingLevel, {
						source: "matching-role",
						role: entry.role,
					})
				: undefined;
		await this.setModel(entry.model, entry.role, { applyRoleFast: true });
		if (this.#requiredThinkingLevel !== undefined) return;
		if (thinkingResolution) this.setThinkingLevel(thinkingResolution.configured);
	}

	/**
	 * Cycle through configured role models in a fixed order.
	 * Skips missing roles and changes only the active session model.
	 * @param roleOrder - Order of roles to cycle through (e.g., ["slow", "default", "smol"])
	 * @param direction - "forward" (default) or "backward"
	 */
	async cycleRoleModels(
		roleOrder: readonly string[],
		direction: "forward" | "backward" = "forward",
	): Promise<RoleModelCycleResult | undefined> {
		const cycle = this.getRoleModelCycle(roleOrder);
		if (!cycle || cycle.models.length === 0) return undefined;
		const currentIncluded = modelsAreEqual(cycle.models[cycle.currentIndex].model, this.#model);
		if (cycle.models.length === 1 && currentIncluded) return undefined;

		const step = direction === "backward" ? -1 : 1;
		const nextIndex = currentIncluded
			? (cycle.currentIndex + step + cycle.models.length) % cycle.models.length
			: direction === "forward"
				? 0
				: cycle.models.length - 1;
		const next = cycle.models[nextIndex];

		await this.applyRoleModel(next);

		return { model: next.model, thinkingLevel: this.thinkingLevel, role: next.role };
	}

	async #getScopedModelsWithApiKey(): Promise<Array<{ model: Model; thinkingLevel?: ThinkingLevel }>> {
		const apiKeysByProvider = new Map<string, string | undefined>();
		const result: Array<{ model: Model; thinkingLevel?: ThinkingLevel }> = [];

		for (const scoped of this.scopedModels) {
			if (!this.#host.modelRegistry.isModelUsageAvailable(scoped.model)) continue;
			const provider = scoped.model.provider;
			let apiKey: string | undefined;
			if (apiKeysByProvider.has(provider)) {
				apiKey = apiKeysByProvider.get(provider);
			} else {
				apiKey = await this.#host.modelRegistry.getApiKeyForProvider(provider, this.#host.sessionId());
				apiKeysByProvider.set(provider, apiKey);
			}

			if (apiKey) {
				result.push(scoped);
			}
		}

		return result;
	}

	async #cycleScopedModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const scopedModels = await this.#getScopedModelsWithApiKey();
		if (scopedModels.length === 0) return undefined;

		const currentIndex = findScopedModelIndex(scopedModels, this.#model);
		if (scopedModels.length === 1 && currentIndex === 0) return undefined;
		const len = scopedModels.length;
		const nextIndex =
			currentIndex === -1
				? direction === "forward"
					? 0
					: len - 1
				: direction === "forward"
					? (currentIndex + 1) % len
					: (currentIndex - 1 + len) % len;
		const next = scopedModels[nextIndex];
		if (
			this.#requiredThinkingLevel !== undefined &&
			!getSelectableEfforts(next.model).includes(this.#requiredThinkingLevel)
		) {
			return undefined;
		}

		// Apply model
		this.#host.modelRegistry.assertModelUsageAvailable(next.model);
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(next.model);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(next.model));
		this.#host.settings.getStorage()?.recordModelUsage(`${next.model.provider}/${next.model.id}`);

		// Apply the scoped model's configured thinking level, preserving auto.
		// A required spawn effort wins over a scoped selector suffix.
		this.setThinkingLevel(this.#requiredThinkingLevel ?? (this.#autoThinking ? AUTO_THINKING : next.thinkingLevel));
		await this.#host.reconcileHead();

		return { model: next.model, thinkingLevel: this.thinkingLevel, isScoped: true };
	}

	async #cycleAvailableModel(direction: "forward" | "backward"): Promise<ModelCycleResult | undefined> {
		const availableModels = this.#host.modelRegistry.getSelectable();
		if (availableModels.length === 0) return undefined;

		const currentModel = this.#model;
		const currentIndex = availableModels.findIndex(m => modelsAreEqual(m, currentModel));
		if (availableModels.length === 1 && currentIndex === 0) return undefined;
		const len = availableModels.length;
		const nextIndex =
			currentIndex === -1
				? direction === "forward"
					? 0
					: len - 1
				: direction === "forward"
					? (currentIndex + 1) % len
					: (currentIndex - 1 + len) % len;
		const nextModel = availableModels[nextIndex];
		if (
			this.#requiredThinkingLevel !== undefined &&
			!getSelectableEfforts(nextModel).includes(this.#requiredThinkingLevel)
		) {
			return undefined;
		}

		const apiKey = await this.#host.modelRegistry.getApiKey(nextModel, this.#host.sessionId());
		if (!apiKey) {
			throw new Error(`No API key for ${nextModel.provider}/${nextModel.id}`);
		}

		this.#host.modelRegistry.assertModelUsageAvailable(nextModel);
		this.#host.clearActiveRetryFallback();
		await this.#host.setModelWithProviderSessionReset(nextModel);
		this.#host.sessionManager.appendModelChange(formatModelStringWithRouting(nextModel));
		this.#host.settings.getStorage()?.recordModelUsage(`${nextModel.provider}/${nextModel.id}`);
		this.#reapplyThinkingLevel();
		await this.#host.reconcileHead();

		return { model: nextModel, thinkingLevel: this.thinkingLevel, isScoped: false };
	}

	/**
	 * Get all available models with valid API keys, filtered by `enabledModels` when configured.
	 * `roleLookup` resolves role aliases in the patterns (default: the current roles).
	 * See {@link filterAvailableModelsByEnabledPatterns} for supported pattern forms and limitations.
	 */
	getAvailableModels(roleLookup?: ModelRoleLookup): Model[] {
		const all = this.#host.modelRegistry.getSelectable();
		const patterns = cfgEnabledModels.get(this.#host.settings);
		if (!patterns || patterns.length === 0) return all;
		return filterAvailableModelsByEnabledPatterns(all, patterns, this.#host.settings, roleLookup);
	}

	/**
	 * Adopt a default model when the session has none: the configured `default`
	 * role resolved within the `enabledModels` scope, else the first credentialed
	 * available model — preferring `preferredProvider`'s models so a fresh sign-in
	 * lands on the provider just authenticated rather than an ambient one (an
	 * `amazon-bedrock`/`google-vertex` transport self-resolving stray credentials,
	 * issue #9967). No-op when a model is already selected or nothing usable is
	 * available. Applies session-only (never persists).
	 */
	async adoptDefaultModel(preferredProvider?: string): Promise<Model | undefined> {
		if (this.#model) return undefined;
		const candidates = this.getAvailableModels();
		const role = resolveModelRoleValue(this.#host.settings.getModelRole("default"), candidates, {
			settings: this.#host.settings,
			matchPreferences: getModelMatchPreferences(this.#host.settings),
		});
		const preferred = preferredProvider
			? candidates.filter(candidate => candidate.provider === preferredProvider)
			: [];
		const pool = preferred.length > 0 ? preferred : candidates;
		const pick =
			role.model ??
			pickDefaultAvailableModel(
				pool.filter(candidate => this.#host.modelRegistry.hasConfiguredAuth(candidate)),
				provider => this.#host.modelRegistry.hasConcreteAuth(provider),
			);
		if (!pick) return undefined;
		try {
			await this.setModel(pick, "default");
			if (role.model && role.explicitThinkingLevel && role.thinkingLevel !== undefined) {
				this.setThinkingLevel(role.thinkingLevel);
			}
			return pick;
		} catch (error) {
			logger.warn("Default model adoption failed after sign-in", { error: String(error) });
			return undefined;
		}
	}

	// =========================================================================
	// Thinking Level Management
	// =========================================================================

	#applyThinkingLevelToAgent(level: ThinkingLevel | undefined): void {
		this.#host.agent.setThinkingLevel(toReasoningEffort(level));
		this.#host.agent.setDisableReasoning(shouldDisableReasoning(level));
	}

	/**
	 * Set the thinking level. `auto` enables per-turn classification. Entering
	 * auto writes its provisional level plus `configured: "auto"` immediately,
	 * giving external readers an authoritative selection receipt before the next
	 * user turn. Later classifications persist only changed concrete resolutions.
	 */
	setThinkingLevel(level: ConfiguredThinkingLevel | undefined, persist: boolean = false): void {
		if (level === AUTO_THINKING) {
			const provisional = clampThinkingLevelToCeiling(
				this.#model,
				resolveProvisionalAutoLevel(this.#model),
				this.thinkingLevelCeilingFor(this.#model),
			);
			const wasAuto = this.#autoThinking;
			const previousLevel = this.#thinkingLevel;
			if (!wasAuto) this.#host.notePromptShapeChanging();
			this.#autoThinking = true;
			this.#autoResolvedLevel = undefined;
			this.#thinkingLevel = provisional;
			this.#applyThinkingLevelToAgent(provisional);
			if (persist) {
				cfgDefaultThinkingLevel.set(this.#host.settings, AUTO_THINKING);
			}
			const isChanging = !wasAuto || previousLevel !== provisional;
			if (isChanging) {
				this.#host.sessionManager.appendThinkingLevelChange(provisional, AUTO_THINKING);
				this.#host.emit({ type: "thinking_level_changed", thinkingLevel: provisional, configured: AUTO_THINKING });
			}
			return;
		}

		const wasAuto = this.#autoThinking;
		if (wasAuto) this.#host.notePromptShapeChanging();
		this.#autoThinking = false;
		this.#autoResolvedLevel = undefined;
		const model = this.#model;
		const ceiling = this.thinkingLevelCeilingFor(model);
		let effectiveLevel: ThinkingLevel | undefined;
		if (this.#requiredThinkingLevel !== undefined && level === this.#requiredThinkingLevel) {
			effectiveLevel = this.#requiredThinkingLevel;
		} else {
			const resolved = resolveThinkingLevelForModel(model, clampThinkingLevelToCeiling(model, level, ceiling));
			effectiveLevel =
				resolved === ThinkingLevel.Off ? resolved : clampThinkingLevelToCeiling(model, resolved, ceiling);
		}
		// Leaving auto must persist even when the resolved effort is unchanged (e.g.
		// auto resolved to medium, then the user pins medium): otherwise the latest
		// session entry keeps `configured: "auto"` and resume re-enables auto.
		const isChanging = wasAuto || effectiveLevel !== this.#thinkingLevel;
		if (isChanging) this.#host.notePromptShapeChanging();

		this.#thinkingLevel = effectiveLevel;
		this.#applyThinkingLevelToAgent(effectiveLevel);

		if (isChanging) {
			this.#host.sessionManager.appendThinkingLevelChange(effectiveLevel, effectiveLevel);
			if (persist && effectiveLevel !== undefined && effectiveLevel !== ThinkingLevel.Off) {
				cfgDefaultThinkingLevel.set(this.#host.settings, effectiveLevel);
			}
			this.#host.emit({ type: "thinking_level_changed", thinkingLevel: effectiveLevel });
		}
	}

	/**
	 * Re-apply the active thinking selection after a model change. Preserves `auto`
	 * (re-clamping the provisional level to the new model); otherwise carries the
	 * current level, clamped to the nearest effort the new model supports.
	 * `fallback` (the new model's own default) applies only when no level is set.
	 */
	#reapplyThinkingLevel(fallback?: ThinkingLevel): void {
		if (this.#requiredThinkingLevel !== undefined) {
			this.setThinkingLevel(this.#requiredThinkingLevel);
			return;
		}
		this.setThinkingLevel(
			this.#autoThinking ? AUTO_THINKING : automaticThinkingLevel(this.#model, this.#thinkingLevel ?? fallback),
		);
	}

	/** All selectable effort selectors for the active model, in cycle order. */
	getAvailableEffortSelectors(): ConfiguredThinkingLevel[] {
		const model = this.#model;
		const efforts = this.getAvailableThinkingLevels();
		if (!model || (!model.reasoning && efforts.length === 0)) return [];
		const ceiling = this.thinkingLevelCeilingFor(model);
		const selectable =
			ceiling === undefined
				? efforts
				: efforts.filter(level => THINKING_EFFORTS.indexOf(level) <= THINKING_EFFORTS.indexOf(ceiling));
		return [ThinkingLevel.Off, AUTO_THINKING, ...selectable];
	}

	/**
	 * Cycle through off, auto, and the model's explicit selectors.
	 * @returns New selector, or undefined if model doesn't support thinking
	 */
	cycleThinkingLevel(): ConfiguredThinkingLevel | undefined {
		const levels = this.getAvailableEffortSelectors();
		if (levels.length === 0) return undefined;
		const configured = this.configuredThinkingLevel();
		const currentLevel = configured === ThinkingLevel.Inherit ? ThinkingLevel.Off : configured;
		const currentIndex = currentLevel ? levels.indexOf(currentLevel) : -1;
		const nextIndex = (currentIndex + 1) % levels.length;
		const nextLevel = levels[nextIndex];
		if (!nextLevel) return undefined;

		this.setThinkingLevel(nextLevel);
		return nextLevel;
	}

	/** Timeout (ms) for per-turn auto-thinking classification before falling back. */
	static readonly #AUTO_THINKING_TIMEOUT_MS = 4000;

	/**
	 * Classify the current user turn and set the effective thinking level for it.
	 * `solutionSpace` is a delegator's open-endedness description (task-spawned turns
	 * only); when non-blank it is classified instead of `promptText`.
	 * Bounded by a timeout + abort; on failure it preserves the last classified
	 * level, or uses the provisional concrete level before the first resolution.
	 * Never throws into the turn, and never clears `#autoThinking`.
	 */
	async applyAutoThinkingLevel(
		promptText: string,
		generation: number,
		solutionSpace?: string,
		triageContext?: {
			context: TurnTriageContext;
			sequence: number;
			agentKind: "main" | "sub";
			isAdvisorSession: boolean;
		},
	): Promise<string | undefined> {
		const model = this.#model;
		if (!model?.reasoning) return;
		// Models with reasoning but no controllable effort surface (devin-agent
		// Cascade routes effort via sibling model ids, not a wire param) have
		// nothing to pick — skip classification rather than discard its result.
		if (minimumSupportedEffort(model) === undefined) return;

		let resolved: Effort | undefined;
		let hint: string | undefined;
		if (this.#host.magicKeywordEnabled("ultrathink") && containsMagicKeyword(promptText, "ultrathink")) {
			// The user explicitly asked for maximum thinking; bypass the classifier
			// (and the `providers.autoThinkingMaxEffort` ceiling) and jump straight
			// to the highest supported level for this model.
			resolved = clampAutoThinkingEffort(model, Effort.Max);
		} else {
			// Off retains legacy classifier calls and the exact journal behavior.
			const triageConfig =
				cfgDecisionTurnTriageMode.get(this.#host.settings) === "off"
					? undefined
					: resolveFeatureConfig(this.#host.settings, "turnTriage");
			const triageEnabled =
				triageConfig !== undefined && triageConfig.mode !== "off" && triageConfig.backendId !== "off";
			if (triageEnabled && isTurnTriageBypass(promptText)) return;
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(), ModelControls.#AUTO_THINKING_TIMEOUT_MS);
			const usageOwner = {
				sessionId: this.#host.sessionManager.getSessionId(),
				parentId: this.#host.sessionManager.getLeafId(),
			};
			try {
				resolved = await classifyDifficulty(
					{ request: promptText, solutionSpace },
					{
						settings: this.#host.settings,
						registry: this.#host.modelRegistry,
						model,
						sessionId: this.#host.sessionId(),
						inferenceSession:
							this.#host.getInferenceSessionContext?.() ??
							this.#host.sessionManager.getInferenceSessionContext(),
						signal: controller.signal,
						onUsage: usage => {
							const entryId = this.#host.sessionManager.appendModelUsage(usage, usageOwner);
							if (entryId) usageOwner.parentId = entryId;
						},
						...(triageEnabled && triageContext
							? {
									triage: {
										context: triageContext.context,
										currentEffort: toReasoningEffort(this.#thinkingLevel),
										entry: {
											generation,
											sequence: triageContext.sequence,
											sessionId: this.#host.sessionId(),
											inferenceSession:
												this.#host.getInferenceSessionContext?.() ??
												this.#host.sessionManager.getInferenceSessionContext(),
											agentKind: triageContext.agentKind,
											isAdvisorSession: triageContext.isAdvisorSession,
											depth: 0,
											sink: this.#host.sessionManager,
										},
										onHint: (text: string) => {
											hint = text;
										},
									},
								}
							: {}),
						telemetry: this.#host.agent.telemetry,
					},
				);
			} catch (error) {
				logger.debug("auto-thinking: classification failed; using fallback level", {
					error: error instanceof Error ? error.message : String(error),
				});
			} finally {
				clearTimeout(timer);
			}
		}

		// Drop the result if the turn was aborted/superseded while classifying, or if another model was
		// selected meanwhile: the classifier chose from this model's levels.
		if (this.#host.promptGeneration() !== generation || !this.#autoThinking || !modelsAreEqual(this.#model, model)) {
			return;
		}

		const effort = clampThinkingLevelToCeiling(
			model,
			resolved ?? this.#autoResolvedLevel ?? resolveProvisionalAutoLevel(model),
			this.thinkingLevelCeilingFor(model),
		);
		if (effort === undefined) return hint;
		this.#resolveAutoThinkingLevel(effort);
		return hint;
	}

	/**
	 * Apply a `chillax` keyword in `promptText`: drop effort to the model's
	 * lowest supported level from the next request on. Only models that take
	 * per-message effort qualify — they switch effort between steps without
	 * rewriting the cached prefix, so a steer relaxes the running turn. In auto
	 * mode the floor is this turn's resolution (later prompts reclassify); a
	 * pinned level is re-pinned lower, never raised, and off stays off.
	 * @returns Whether the keyword applied, so auto classification must not run for the turn.
	 */
	applyChillax(promptText: string): boolean {
		if (!this.#host.magicKeywordEnabled("chillax") || !containsMagicKeyword(promptText, "chillax")) return false;
		const model = this.#model;
		if (!model?.reasoning || !takesPerMessageEffort(model)) return false;
		const floor = minimumSupportedEffort(model);
		if (floor === undefined) return false;
		if (this.#autoThinking) {
			this.#resolveAutoThinkingLevel(floor);
			return true;
		}
		const current = toReasoningEffort(this.#thinkingLevel);
		if (current !== undefined && THINKING_EFFORTS.indexOf(floor) < THINKING_EFFORTS.indexOf(current)) {
			this.setThinkingLevel(floor);
		}
		return true;
	}

	/**
	 * Settle auto on the level a starting run thinks at when no classification
	 * resolved it (IRC wakes, resumed runs, agent-originated and synthetic turns),
	 * so readers stop showing auto as pending while the agent runs at a concrete
	 * level. The next user turn still reclassifies.
	 */
	settleAutoThinkingLevel(): void {
		if (!this.#autoThinking || this.#autoResolvedLevel !== undefined) return;
		const effort = toReasoningEffort(this.#thinkingLevel);
		if (effort !== undefined) this.#resolveAutoThinkingLevel(effort);
	}

	/** Publish `effort` as the turn's auto resolution; the transcript records only a changed level. */
	#resolveAutoThinkingLevel(effort: Effort): void {
		const shouldPersistResolution = this.#thinkingLevel !== effort;
		this.#autoResolvedLevel = effort;
		this.#thinkingLevel = effort;
		this.#applyThinkingLevelToAgent(effort);
		if (shouldPersistResolution) {
			this.#host.sessionManager.appendThinkingLevelChange(effort, AUTO_THINKING);
		}
		this.#host.emit({
			type: "thinking_level_changed",
			thinkingLevel: effort,
			configured: AUTO_THINKING,
			resolved: effort,
		});
	}

	/**
	 * True when the active model's family has selected `priority` or `ultrafast`.
	 * Returns false when there is no model or service-tier family, e.g. Fireworks
	 * (which has its own Providers › Fireworks Tier toggle).
	 *
	 * For "is a fast tier actually applied to the next request?" use
	 * {@link isFastModeActive} instead.
	 */
	isFastModeEnabled(): boolean {
		const model = this.#model;
		if (!model) return false;
		const family = serviceTierFamily(model);
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		if (model.provider === "stencil" && !shouldSendServiceTier(tier, model)) return false;
		return tier === "priority" || tier === "ultrafast";
	}

	/**
	 * True when `setFastMode(true)` can select `priority` for the active model and
	 * that tier reaches its requests, by the same rule as the `:fast` speed suffix.
	 * Turning Fast off does not depend on it.
	 */
	isFastModeSupported(): boolean {
		return this.#model !== undefined && realizesServiceTierSetting("priority", this.#model);
	}

	/** True when the active model's OpenAI family is set to `ultrafast`. */
	isUltrafastModeEnabled(): boolean {
		const model = this.#model;
		return (
			model !== undefined &&
			serviceTierFamily(model) === "openai" &&
			this.#serviceTierByFamily.openai === "ultrafast" &&
			(model.provider !== "stencil" || shouldSendServiceTier("ultrafast", model))
		);
	}

	/**
	 * True when a fast tier is actually realized on the wire for the currently
	 * selected model: `priority` (OpenAI/Google `service_tier`, direct Anthropic
	 * fast mode, or Fireworks priority), or `ultrafast` where the model offers
	 * it. Returns false for tiers the active model can't realize and when no
	 * model is selected.
	 */
	isFastModeActive(): boolean {
		const model = this.#model;
		if (!model) return false;
		// A fast-mode SKU sends Fast whatever the tier, so only the endpoint's fallback latch turns it off.
		if (!anthropicForcesFastMode(model)) {
			if (!this.#realizedFastTier(model, this.#serviceTierByFamily)) return false;
			const family = serviceTierFamily(model);
			if (family && this.#withheldTierFamilies.has(family)) return false;
		}
		return !isAnthropicFastModeFallbackDisabled(this.#host.providerSessionState, model);
	}

	/**
	 * The fast tier a fresh session on `model` would realize from `tier.*` settings,
	 * ignoring live session toggles. Feeds the next launch's startup status prepaint.
	 */
	configuredFastTier(model: Model): FastServiceTier | undefined {
		return this.#realizedFastTier(model, cfgTiers.get(this.#host.settings));
	}

	/**
	 * The fast tier a request to `model` realizes now, as the statusline marks it: the effective tier
	 * (a provider tier setting such as Fireworks' included) where `model` realizes it, and none on the
	 * active model while its tier is withheld or Anthropic fast mode fell back.
	 */
	realizedFastTier(model: Model): FastServiceTier | undefined {
		const tier = this.#realizedFastTier(model, this.#serviceTierByFamily);
		if (!tier || !modelsAreEqual(model, this.#model)) return tier;
		return this.isFastModeActive() ? tier : undefined;
	}

	#realizedFastTier(model: Model, tiers: ServiceTierByFamily): FastServiceTier | undefined {
		const tier = serviceTierForModel(this.#host.settings, model, tiers);
		if (tier === "ultrafast") return shouldSendServiceTier(tier, model) ? tier : undefined;
		return realizesPriorityServiceTier(tier, model) ? "priority" : undefined;
	}

	/**
	 * Effective wire service-tier for a request to `model`. Fireworks models take
	 * the Priority serving path only when the Providers › Fireworks Tier setting
	 * is `"priority"` (and never for `-fast` variants, whose Fast serving path is
	 * mutually exclusive with Priority). Every other model resolves the live
	 * per-family tier map down to the entry for its family.
	 */
	effectiveServiceTier(model: Model | undefined = this.#model): ServiceTier | undefined {
		return model ? serviceTierForModel(this.#host.settings, model, this.#serviceTierByFamily) : undefined;
	}

	/** The live per-family tier map, or `null` when empty (for session persistence). */
	serviceTierEntry(): ServiceTierByFamily | null {
		return Object.keys(this.#serviceTierByFamily).length > 0 ? this.#serviceTierByFamily : null;
	}

	/**
	 * Record whether the latest turn on `model` ran without its service tier
	 * because the account that served it does not offer one. Returns whether
	 * that is a change, so the session announces each transition once.
	 */
	noteServiceTierWithheld(model: Model, withheld: boolean): boolean {
		const family = serviceTierFamily(model);
		if (!family || this.#withheldTierFamilies.has(family) === withheld) return false;
		if (withheld) this.#withheldTierFamilies.add(family);
		else this.#withheldTierFamilies.delete(family);
		return true;
	}

	/**
	 * Forget the provider refusals recorded for `tier` on `model`, so turning a
	 * fast tier on again probes every credential afresh instead of waiting out
	 * a cooldown the user may have just fixed (usage credits enabled, plan
	 * upgraded).
	 */
	#rearmServiceTier(model: Model, tier: ServiceTier): void {
		void this.#host.modelRegistry.authStorage.limits.rearmServiceTier(model.provider, tier, model.id).catch(error => {
			logger.debug("Service tier re-arm failed", { provider: model.provider, tier, error: String(error) });
		});
	}

	/**
	 * Set the fast tier of `model`'s family (`undefined` clears it), re-arming `model`'s recorded
	 * credential refusal of the tier first as `/fast` and `/ultrafast` do. `model` need not be the
	 * active model (the /models hub steps any row's family).
	 */
	setFamilyFastTier(model: Model, tier: FastServiceTier | undefined): void {
		const family = serviceTierFamily(model);
		if (!family) return;
		if (tier) this.#rearmServiceTier(model, tier);
		this.setServiceTierFamily(family, tier);
	}

	/** Set one family's tier (or clear it with `undefined`); persists the change. */
	setServiceTierFamily(family: ServiceTierFamily, tier: ServiceTier | undefined): void {
		this.#withheldTierFamilies.delete(family);
		if (this.#serviceTierByFamily[family] === tier) return;
		const next: ServiceTierByFamily = { ...this.#serviceTierByFamily };
		if (tier) next[family] = tier;
		else delete next[family];
		this.#applyServiceTierByFamily(next);
	}

	/** Replace the whole per-family tier map; persists + re-arms Anthropic fast mode. */
	#applyServiceTierByFamily(next: ServiceTierByFamily): void {
		// Re-arming Anthropic priority clears the per-session fast-mode auto-disable
		// so the next request actually carries `speed: "fast"` again.
		if (next.anthropic === "priority" && this.#serviceTierByFamily.anthropic !== "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#serviceTierByFamily = next;
		this.#host.sessionManager.appendServiceTierChange(this.serviceTierEntry());
	}

	/**
	 * Sets the active model family's tier to `priority`, or clears its fast tier
	 * (`priority` or `ultrafast`) when disabling.
	 * Returns `false` when the model has no service-tier family, or when enabling
	 * would not change its requests ({@link isFastModeSupported}), so callers can
	 * report that fast mode is unavailable instead of claiming success.
	 */
	setFastMode(enabled: boolean): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family) return false;
		if (!enabled) {
			const tier = this.#serviceTierByFamily[family];
			if (tier === "priority" || tier === "ultrafast") this.setServiceTierFamily(family, undefined);
			return true;
		}
		if (!this.isFastModeSupported()) return false;
		if (family === "anthropic" && this.#serviceTierByFamily.anthropic === "priority") {
			clearAnthropicFastModeFallback(this.#host.providerSessionState);
		}
		this.#rearmServiceTier(model, "priority");
		this.setServiceTierFamily(family, "priority");
		return true;
	}

	/**
	 * Sets the OpenAI family to `ultrafast`. Enabling requires the active model
	 * to realize the tier (first-party OpenAI, or a Codex model whose discovery
	 * advertises it) or at least the `priority` fallback the selection resolves
	 * to on a model without Ultrafast; otherwise the tier is left unchanged and
	 * `false` is returned. Disabling clears only an `ultrafast` selection.
	 */
	setUltrafastMode(enabled: boolean): boolean {
		const model = this.#model;
		if (!enabled) {
			if (this.#serviceTierByFamily.openai === "ultrafast") this.setServiceTierFamily("openai", undefined);
			return true;
		}
		if (!model || !realizesServiceTierSetting("ultrafast", model)) return false;
		this.#rearmServiceTier(model, shouldSendServiceTier("ultrafast", model) ? "ultrafast" : "priority");
		this.setServiceTierFamily("openai", "ultrafast");
		return true;
	}

	/**
	 * Set the active model family's tier from a `:<speed>` suffix (`/model opus:fast`); `std` clears it.
	 * Returns false, leaving tiers unchanged, when the model cannot run the speed.
	 */
	setModelSpeed(speed: ModelSpeed): boolean {
		const model = this.#model;
		const family = model ? serviceTierFamily(model) : undefined;
		if (!model || !family || !supportedModelSpeeds(model).includes(speed)) return false;
		if (speed === "fast") return this.setFastMode(true);
		if (speed === "ultrafast") return this.setUltrafastMode(true);
		this.setServiceTierFamily(family, serviceTierSettingToTier(MODEL_SPEED_TIERS[speed]));
		return true;
	}

	toggleFastMode(): boolean {
		if (!this.setFastMode(!this.isFastModeEnabled())) return false;
		return this.isFastModeEnabled();
	}

	/**
	 * Apply `role`'s `modelRoleFast` preference to the active model's service-tier family, as a
	 * role-driven switch does (see {@link Settings.getRoleSwitchFast}). A later `/fast` still wins
	 * until the next role switch. Returns whether the tier changed (and was recorded). Based on
	 * upstream PR #15033 by tuandinh0801.
	 */
	applyRoleFastMode(role: string): boolean {
		const model = this.#model;
		if (!model) return false;
		const fast = this.#host.settings.getRoleSwitchFast(role);
		if (fast === undefined) return false;
		if (withRoleFastTier(this.#serviceTierByFamily, model, fast) !== this.#serviceTierByFamily) {
			return this.setFastMode(fast);
		}
		// The family already runs a fast tier the model takes: turn it back on as `/fast` does, so a
		// cached credential refusal, a withheld mark or Anthropic's fast-mode fallback does not keep the
		// fast role at standard speed. Nothing new is recorded.
		const family = serviceTierFamily(model);
		const tier = family ? this.#serviceTierByFamily[family] : undefined;
		if (fast && (tier === "priority" || tier === "ultrafast")) {
			if (family === "anthropic") clearAnthropicFastModeFallback(this.#host.providerSessionState);
			this.setFamilyFastTier(model, tier);
		}
		return false;
	}

	/**
	 * Get available thinking levels for current model.
	 */
	getAvailableThinkingLevels(): ReadonlyArray<Effort> {
		if (!this.#model) return [];
		return getSelectableEfforts(this.#model);
	}
}
