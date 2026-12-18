/**
 * The model policy a session presents to a Supervisor on every launch; the Supervisor narrows the
 * launch to it on top of its own policy.json.
 */
import type { ModelRegistry } from "../config/model-registry";
import { loadModelPolicy } from "../config/model-policy";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { cfgEnabledModels } from "../config/model-settings";
import type { Settings } from "../config/settings";

/** Wire shape of a launch's `caller_model_policy` argument. */
export interface SupervisorCallerModelPolicy {
	mode?: string;
	models?: Record<string, string[]>;
	routes?: string[];
	chain_only?: string[];
	scope?: string[];
}

const GLOB = /[*?[]/;

/**
 * The session's effective model policy as the Supervisor's `caller_model_policy`: the operator's
 * `modelPolicy` grants when configured, and the `enabledModels` scope with exact entries resolved
 * to `provider/id` through `modelRegistry` when given. `undefined` when neither restricts anything.
 */
export function supervisorCallerModelPolicy(
	settings: Settings,
	modelRegistry?: Pick<ModelRegistry, "getAvailable">,
): SupervisorCallerModelPolicy | undefined {
	const out: SupervisorCallerModelPolicy = {};
	const policy = loadModelPolicy(settings);
	if (policy.configured) {
		out.mode = policy.mode;
		out.models = Object.fromEntries([...policy.models].map(([id, efforts]) => [id, [...efforts]]));
		if (policy.routes.length > 0) out.routes = [...policy.routes];
		if (policy.chainOnly.size > 0) out.chain_only = [...policy.chainOnly];
	}
	const scope: string[] = [];
	let available: ReturnType<ModelRegistry["getAvailable"]> | undefined;
	for (const entry of cfgEnabledModels.get(settings)) {
		const pattern = entry.trim();
		if (!pattern) continue;
		let model: { provider: string; id: string } | undefined;
		if (modelRegistry && !GLOB.test(pattern)) {
			try {
				model = resolveModelRoleValue(pattern, (available ??= modelRegistry.getAvailable()), {
					settings,
					matchPreferences: getModelMatchPreferences(settings),
				}).model;
			} catch {}
		}
		scope.push(model ? `${model.provider}/${model.id}` : pattern);
	}
	if (scope.length > 0) out.scope = scope;
	return out.models || out.scope ? out : undefined;
}
