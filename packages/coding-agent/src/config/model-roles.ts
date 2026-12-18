/**
 * Built-in model roles and role metadata helpers.
 */

import { sendsVideoInputOnWire } from "@oh-my-pi/pi-ai/providers/vision-guard";
import { type Model, modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	KIND_ROLE_IDS,
	MODEL_ROLE_IDS,
	type ModelBrowserRegistry,
	type ModelRole,
} from "../modes/view-model/overlays/model-browser";
import type { ModelRoleSelectionScope } from "../modes/view-model/overlays/model-hub";
import type { ModelRegistry } from "./model-registry";
import type { Settings } from "./settings";
import { cfgCycleOrder, cfgModelTags } from "./model-settings";
import { isForegroundKey } from "@oh-my-pi/pi-tui/theme/schema";
import type { ModelBrowserRoleInfo } from "../modes/view-model/overlays/model-browser";

/** Canonical prefix for a configured model role selector. */
export const MODEL_ROLE_ALIAS_PREFIX = "@";

/** Legacy prefix accepted for backwards-compatible role selectors. */
export const LEGACY_MODEL_ROLE_ALIAS_PREFIX = "pi/";

/** Shorthand selector for the default model role. */
export const DEFAULT_MODEL_ROLE_ALIAS = "*";

/** Format a model role as its canonical selector. */
export function formatModelRoleAlias(role: string): string {
	return `${MODEL_ROLE_ALIAS_PREFIX}${role}`;
}

export type { ModelRole } from "../modes/view-model/overlays/model-browser";
export { CHAT_MODEL_ROLE_IDS, KIND_ROLE_IDS, MODEL_ROLE_IDS } from "../modes/view-model/overlays/model-browser";

export type ModelRoleInfo = ModelBrowserRoleInfo;

function acceptsChat(model: Model): boolean {
	return modelKind(model) === "chat";
}

function acceptsTinyOrChat(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "tiny" || kind === "chat";
}

/** Chat models a video part reaches on their wire (Gemini SKUs on Google wires). */
export function acceptsVideoChat(model: Model): boolean {
	return modelKind(model) === "chat" && sendsVideoInputOnWire(model);
}

function acceptsWeb(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "search" || (kind === "chat" && model.webSearch !== undefined);
}

function acceptsJudge(model: Model): boolean {
	const kind = modelKind(model);
	return kind === "judge" || kind === "tiny" || kind === "chat";
}

export const MODEL_ROLES: Record<ModelRole, ModelRoleInfo> = {
	default: { tag: "DEFAULT", name: "Default", color: "success", section: "chat", accepts: acceptsChat },
	smol: { tag: "SMOL", name: "Fast", color: "warning", section: "chat", accepts: acceptsChat },
	slow: { tag: "SLOW", name: "Thinking", color: "accent", section: "chat", accepts: acceptsChat },
	vision: { tag: "VISION", name: "Vision", color: "error", section: "chat", accepts: acceptsChat },
	video: { tag: "VIDEO", name: "Video", color: "accent", section: "chat", accepts: acceptsVideoChat },
	plan: { tag: "PLAN", name: "Architect", color: "muted", section: "chat", accepts: acceptsChat },
	commit: { tag: "COMMIT", name: "Commit", color: "dim", section: "chat", accepts: acceptsChat },
	tiny: { tag: "TINY", name: "Tiny", color: "dim", section: "chat", accepts: acceptsTinyOrChat },
	memory: { tag: "MEMORY", name: "Memory", color: "dim", section: "chat", accepts: acceptsTinyOrChat },
	task: { tag: "TASK", name: "Subtask", color: "muted", section: "chat", accepts: acceptsChat },
	advisor: { tag: "ADVISOR", name: "Advisor", color: "accent", section: "chat", accepts: acceptsChat },
	widget: { tag: "WIDGET", name: "Job widgets", color: "dim", section: "chat", accepts: acceptsChat },
	image: {
		tag: "IMAGE",
		name: "Image generation",
		color: "accent",
		section: "kind",
		accepts: model => modelKind(model) === "image",
	},
	web: { tag: "WEB", name: "Web search", color: "success", section: "kind", accepts: acceptsWeb },
	speech: {
		tag: "SPEECH",
		name: "Speech",
		color: "warning",
		section: "kind",
		accepts: model => modelKind(model) === "tts",
	},
	dictation: {
		tag: "DICTATION",
		name: "Dictation",
		color: "warning",
		section: "kind",
		accepts: model => modelKind(model) === "stt",
	},
	live: {
		tag: "LIVE",
		name: "Live voice",
		color: "accent",
		section: "kind",
		accepts: model => modelKind(model) === "realtime",
	},
	judge: { tag: "JUDGE", name: "Judge", color: "muted", section: "kind", accepts: acceptsJudge },
	rerank: {
		tag: "RERANK",
		name: "Rerank",
		color: "muted",
		section: "kind",
		accepts: model => modelKind(model) === "rerank",
	},
};

export type RoleInfo = ModelRoleInfo;

/** Whether a role belongs to the non-chat model-kind section. */
export function isKindRole(role: string): boolean {
	return KIND_ROLE_IDS.some(id => id === role);
}

function isModelRole(role: string): role is ModelRole {
	return MODEL_ROLE_IDS.some(id => id === role);
}

/** Available models eligible for a role, including keyless runner models. */
export function roleCandidatePool(role: string, settings: Settings, registry: ModelBrowserRegistry): Model[] {
	return registry.getAvailable("all").filter(getRoleInfo(role, settings).accepts);
}

/** {@link roleCandidatePool} over one provider's catalog, without reading the others. */
export function providerRoleCandidatePool(
	role: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAvailableForProviders">,
	provider: string,
): Model[] {
	return registry.getAvailableForProviders(new Set([provider]), "all").filter(getRoleInfo(role, settings).accepts);
}

/**
 * Return the canonical set of known roles for selector/carousel UI.
 *
 * Built-ins always come first. Configured cycle order, model assignments, and
 * tag metadata can introduce additional custom roles without requiring duplicate
 * entries across settings.
 */
export function getKnownRoleIds(settings: Settings, scope: ModelRoleSelectionScope = "session"): string[] {
	const roles: string[] = MODEL_ROLE_IDS.filter(role => !MODEL_ROLES[role].hidden);
	const seen = new Set<string>(roles);
	const addRole = (role: string) => {
		if (seen.has(role)) return;
		seen.add(role);
		roles.push(role);
	};

	const cycleOrder = scope === "global" ? settings.getTrustedGlobal(cfgCycleOrder) : cfgCycleOrder.get(settings);
	if (scope !== "project") {
		for (const role of cycleOrder) addRole(role);
	}
	for (const role in settings.getModelRoles(scope === "session" ? undefined : scope)) addRole(role);
	const tags = scope === "global" ? settings.getTrustedGlobal(cfgModelTags) : cfgModelTags.get(settings);
	for (const role in tags) addRole(role);

	return roles;
}

/**
 * Get role info for a role name (built-in or custom).
 * Configured metadata overrides built-in defaults when present.
 */
export function getRoleInfo(role: string, settings: Settings, scope: ModelRoleSelectionScope = "session"): RoleInfo {
	const builtIn = isModelRole(role) ? MODEL_ROLES[role] : undefined;
	const configuredTags = scope === "global" ? settings.getTrustedGlobal(cfgModelTags) : cfgModelTags.get(settings);
	const configured = Object.hasOwn(configuredTags, role) ? configuredTags[role] : undefined;

	if (configured) {
		return {
			tag: builtIn?.tag,
			name: configured.name || builtIn?.name || role,
			color: configured.color && isForegroundKey(configured.color) ? configured.color : builtIn?.color,
			hidden: configured.hidden,
			accepts: builtIn?.accepts ?? acceptsChat,
			section: builtIn?.section ?? "chat",
		};
	}

	if (builtIn) return builtIn;

	return { name: role, color: "muted", accepts: acceptsChat, section: "chat" };
}
