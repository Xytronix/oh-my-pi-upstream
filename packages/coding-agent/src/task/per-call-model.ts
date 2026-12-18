/**
 * Per-call `model` selectors: task items, eval `agent()`/`workpool()` and Supervisor `remote`
 * launches share this gate and this resolver, so one selector names the same model and effort and
 * is approved under the same grants and model policy wherever it is sent.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import {
	applyModelPolicy,
	canonicalModelId,
	cfgModelPolicySelect,
	findPolicyModel,
	loadModelPolicy,
	localModel,
	type ModelPolicy,
	modelPolicyActive,
	ModelPolicyError,
	type ModelPolicyPath,
	modelPolicySelectEnabled,
	policyModelKind,
	splitPolicySelector,
} from "../config/model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	type AgentModelPatternSource,
	formatModelStringWithRouting,
	resolveConfiguredModelPatterns,
	resolveExplicitModelRole,
	resolveModelOverride,
	resolveModelRoleValue,
	type ResolvedModelOverride,
	splitRoleAliasThinkingSuffix,
} from "../config/model-resolver";
import { isKindRole } from "../config/model-roles";
import { formatModelSelectorValue } from "../config/model-selector";
import type { Settings } from "../config/settings";
import { AUTO_THINKING } from "../thinking/levels";
import { assertPerCallModelApproved, PerCallModelError, type PerCallModelGrants } from "./model-approval";

/** Who sends a per-call `model`: decides the `modelPolicy.select` gate, the policy log path and the wording. */
export type PerCallModelCaller = "task" | "eval" | "remote";

const EXACT_MODEL_SELECTOR = /^[^\s/@,*?[\]{}]+\/[^\s,*?{}]+$/;
const ROLE_MODEL_SELECTOR = /^@[^\s/@,*?[\]{}:]+(?::[^\s/@,*?[\]{}:]+)?$/;

/** Whether `model` has the per-call shape, one string or a string array; {@link invalidModelSelectorReason} checks the selectors. */
export function isPerCallModelShape(model: unknown): model is string | string[] {
	return typeof model === "string" || (Array.isArray(model) && model.every(entry => typeof entry === "string"));
}

/**
 * The per-call gate's refusal for `caller` calls, or `undefined` when `modelPolicy.select` allows
 * them. A remote launch names its model as a launch field, so the task/eval gate does not apply to
 * it; its grants and the model policy still do.
 */
export function perCallModelDisabledReason(settings: Settings, caller: PerCallModelCaller): string | undefined {
	if (caller === "remote" || modelPolicySelectEnabled(settings, caller)) return undefined;
	const mode = cfgModelPolicySelect.get(settings);
	const operatorMode = cfgModelPolicySelect.get(settings.grantAuthority());
	// Project settings can turn the gate off but never on, so name both values when they differ.
	const setting = mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`;
	return `Per-call model is disabled for ${caller} calls (modelPolicy.select: ${setting}). Omit model to use the agent's configured model.`;
}

/** Per-call `model` candidates in caller order: one selector, or a non-empty array of them. */
function perCallModelCandidates(model: unknown): string[] | undefined {
	if (!isPerCallModelShape(model)) return undefined;
	if (typeof model === "string") return [model.trim()];
	return model.length > 0 ? model.map(entry => entry.trim()) : undefined;
}

/**
 * A blank `model` is absence, not a selector: callers that emit JSON pad optional
 * fields with `""` or `[]`, and whitespace alone names no model.
 */
export function normalizeModelSelector<T>(model: T): T | undefined {
	if (typeof model === "string") return model.trim() === "" ? undefined : model;
	return Array.isArray(model) && model.length === 0 ? undefined : model;
}

/**
 * Why a per-call `model` cannot be used before dispatch: the `modelPolicy.select` gate first, so a
 * caller is never told to fix a selector it may not send, then anything but an exact
 * `provider/model-id[:level]`, a `@role[:level]`, or a non-empty ordered array of them.
 * `undefined` when there is no problem; whether a role is configured is checked at preflight.
 * Model-facing callers drop a blank `model` with {@link normalizeModelSelector} first, so a blank
 * value that still arrives here is rejected rather than read as the agent's own model.
 */
export function invalidModelSelectorReason(
	model: unknown,
	label: string,
	gate: { settings: Settings; invocationKind: PerCallModelCaller },
): string | undefined {
	if (model === undefined) return undefined;
	const disabled = perCallModelDisabledReason(gate.settings, gate.invocationKind);
	if (disabled) return disabled;
	const candidates = perCallModelCandidates(model);
	if (
		candidates?.every(
			candidate =>
				ROLE_MODEL_SELECTOR.test(candidate) ||
				// Settings make a legacy `pi/<custom role>` alias read as the role it names: only `@role` selects a role.
				(EXACT_MODEL_SELECTOR.test(candidate) && resolveExplicitModelRole(candidate, gate.settings) === undefined),
		)
	) {
		return undefined;
	}
	return `${label} has an invalid \`model\` value ${JSON.stringify(model)}. Use an exact provider/model-id or a configured @role, optionally followed by a supported :level, or an ordered array of them. Legacy pi/<role> aliases, globs, comma lists and partial ids are not accepted.`;
}

/** One approved candidate, in the caller's order. */
export interface PerCallModelChoice {
	/** Routed `provider/model-id[:level]` selector; a role candidate carries its value's level. */
	pattern: string;
	/** Local dispatch needs a catalog model; a Supervisor pick can carry just its canonical pattern and effort. */
	model?: Model<Api>;
	/** The role a `@role` candidate named. */
	role?: string;
	/** The effort the approval checked: the caller's own `:level` or effort, else the role value's level. */
	effort?: string;
	/** A report-mode policy finding for this candidate. */
	report?: string;
}

/** A per-call `model` resolved and approved under the operator's grants. */
export interface PerCallModelResolution {
	/** Exact `provider/model-id[:level]` selectors in preference order; role candidates are expanded through their configured values. */
	patterns: string[];
	/** Host-owned role provenance for the candidate actually chosen, including candidates in a list. */
	patternSources: AgentModelPatternSource[];
	/** The role of a request that is one `@role` selector, reported as the spawn's role; revival still pins the resolved model. */
	role?: string;
	/** Registry built for role resolution when the session had none; the child must run against the same catalog. */
	modelRegistry?: ModelRegistry;
	/** The approved candidates; empty while the catalog is not loaded yet (the executor checks again). */
	choices: PerCallModelChoice[];
}

export interface PerCallModelRequest {
	caller: PerCallModelCaller;
	selector: unknown;
	/** The caller's coarse effort (task `effort`, remote `thinking`); a selector's own `:level` must agree with it. */
	effort?: string;
	/**
	 * `"none"` pins the spawn to each selector's primary: an ordered selector list is refused
	 * (the list IS a fallback order), and a `@role` resolves only its first configured pattern
	 * rather than offering its alternates.
	 */
	fallback?: "none";
	grants: PerCallModelGrants;
	modelRegistry?: ModelRegistry;
	/** Builds the registry a role needs when the session has none. */
	createRegistry?: () => Promise<ModelRegistry>;
	/**
	 * A default the settings chose, not the caller: the `modelPolicy.select` gate does not apply,
	 * `@default` and chain-only models are allowed, and policy findings name this setting.
	 */
	implicitSetting?: string;
	/** Log policy findings now; a preflight whose launch repeats the check passes false. */
	log: boolean;
	fail: (message: string) => never;
}

/**
 * A role alias with its own `:level` stacks it onto the value's (`id:medium:high`); the last
 * level wins. Stop at a literal grant, since even a level-shaped suffix can be part of an id.
 */
function policyRouteSelector(policy: ModelPolicy, candidate: string) {
	const { identity, effort } = splitPolicySelector(policy, candidate);
	let base = identity;
	let grant = findPolicyModel(policy, base);
	while (!grant) {
		const inner = splitPolicySelector(policy, base);
		if (inner.identity === base) break;
		base = inner.identity;
		grant = findPolicyModel(policy, base);
	}
	const level = effort && effort !== AUTO_THINKING ? (effort as ResolvedModelOverride["thinkingLevel"]) : undefined;
	return { identity: grant ? base : identity, grant, level };
}

/**
 * An exact Supervisor pick runs against the destination's catalog and credentials. This host's
 * catalog can disqualify a known non-chat id the policy leaves unclassified, not an unknown id.
 * Keep an ungranted identity intact for the policy's enforce/report decision.
 */
export function remotePolicySelection(policy: ModelPolicy, source: string, registry?: Pick<ModelRegistry, "getAll">) {
	if (!modelPolicyActive(policy) || !EXACT_MODEL_SELECTOR.test(source)) return undefined;
	const { identity, grant, level } = policyRouteSelector(policy, source);
	const id = grant?.id ?? identity;
	let kind = policyModelKind(policy, id);
	if (!kind && registry) {
		const canonical = canonicalModelId(id, policy.routes);
		const row = registry
			.getAll("all")
			.find(model => canonicalModelId(`${model.provider}/${model.id}`, policy.routes) === canonical);
		if (row) kind = modelKind(row);
	}
	return { id, level, kind };
}

/** A local dispatch needs a credentialed route to the policy id, not merely a grant. */
export function policyRouteResolution(
	settings: Settings,
	candidate: string,
	registry: Pick<ModelRegistry, "getAll">,
	chat: readonly Model<Api>[],
): ResolvedModelOverride | undefined {
	const policy = loadModelPolicy(settings);
	if (!policy.configured) return undefined;
	const { identity, grant, level } = policyRouteSelector(policy, candidate);
	if (!grant) return undefined;
	const available = new Set(chat.map(model => `${model.provider}/${model.id}`));
	const model = localModel(policy, identity, registry.getAll(), available);
	if (!model || !available.has(`${model.provider}/${model.id}`)) return undefined;
	return {
		model,
		explicitThinkingLevel: level !== undefined,
		...(level ? { thinkingLevel: level } : {}),
	};
}

/**
 * Validate a per-call `model`, resolve each candidate to the exact model it runs as, and approve it
 * under the grants (the model policy once it is configured). Fails through `request.fail`.
 */
export async function resolvePerCallModel(request: PerCallModelRequest): Promise<PerCallModelResolution> {
	const { grants, fail, selector, effort, implicitSetting } = request;
	const settings = grants.settings;
	// A remote launch is checked and logged as a Supervisor pick.
	const path: ModelPolicyPath = implicitSetting
		? "implicit"
		: request.caller === "remote"
			? "supervisor"
			: request.caller;
	if (!implicitSetting) {
		const selectorProblem = invalidModelSelectorReason(selector, "The call", {
			settings,
			invocationKind: request.caller,
		});
		if (selectorProblem) fail(selectorProblem);
	}
	// Roles, their values and the grants come from the operator's settings, never a subagent
	// overlay that the executor fills from advisor frontmatter or a retry-role snapshot.
	const operatorSettings = settings.grantAuthority();
	const candidates = perCallModelCandidates(selector) ?? [];
	if (request.fallback === "none" && candidates.length > 1) {
		fail(`\`fallback: "none"\` conflicts with an ordered \`model\` list. Give one selector or drop \`fallback\`.`);
	}
	const roles = candidates.map(candidate => {
		if (!ROLE_MODEL_SELECTOR.test(candidate)) return undefined;
		const requestedRole = splitRoleAliasThinkingSuffix(candidate).base.slice(1);
		const role = resolveExplicitModelRole(candidate, operatorSettings);
		// An `@name` the resolver does not know is an unconfigured custom role.
		if (role === undefined) return fail(`\`model\` ${JSON.stringify(candidate)} names no configured model role.`);
		if (role === "default" && !implicitSetting) {
			fail(
				`\`model\` ${JSON.stringify(candidate)} is not a per-call selector: omit model to use the agent's configured model, or name the parent's model exactly.`,
			);
		}
		if (isKindRole(role))
			fail(`\`model\` ${JSON.stringify(candidate)} names a non-chat role; a subagent needs a chat model.`);
		if (
			!Object.hasOwn(operatorSettings.getModelRoles(), requestedRole) ||
			!operatorSettings.getModelRole(requestedRole)?.trim()
		) {
			fail(
				`\`model\` ${JSON.stringify(candidate)} names role "${requestedRole}", which has no modelRoles entry. Only configured roles are per-call selectors; built-in role defaults are not.`,
			);
		}
		return role;
	});
	const role = candidates.length === 1 ? roles[0] : undefined;
	// A role candidate expands through its configured value; any other candidate stays literal.
	// `fallback: "none"` keeps only the role's primary pattern: later patterns are its
	// alternates, and pinning must not substitute one even when the primary is unusable.
	const rolePatterns = (candidate: string, candidateRole: string | undefined) => {
		if (!candidateRole) return [candidate];
		const patterns = resolveConfiguredModelPatterns(candidate, operatorSettings);
		return request.fallback === "none" ? patterns.slice(0, 1) : patterns;
	};
	const unresolvedSources = candidates.flatMap((candidate, index) =>
		rolePatterns(candidate, roles[index]).map(pattern => ({
			pattern,
			role: roles[index],
		})),
	);
	const unresolved = unresolvedSources.map(source => source.pattern);
	// A role value is only a pattern until a catalog resolves it, and the executor matches per-call
	// patterns exactly. Build the registry the executor would create now and hand it to the child.
	let modelRegistry = request.modelRegistry;
	let ownRegistry: ModelRegistry | undefined;
	if (!modelRegistry && roles.some(Boolean) && request.createRegistry) {
		ownRegistry = await request.createRegistry();
		modelRegistry = ownRegistry;
	}
	const policy = request.caller === "remote" ? loadModelPolicy(settings) : undefined;
	const remotePolicy = policy && modelPolicyActive(policy) ? policy : undefined;
	if (!modelRegistry && !remotePolicy)
		return { patterns: unresolved, patternSources: unresolvedSources, role, choices: [] };
	// Finish an in-flight catalog refresh first, even when some models are already loaded: a provider
	// still loading would otherwise make a configured role look unavailable or a candidate be skipped.
	await modelRegistry?.awaitBackgroundRefresh();
	// A registry that is still empty is checked again in the executor once models are loaded.
	if (!remotePolicy && modelRegistry?.getAvailable().length === 0)
		return {
			patterns: unresolved,
			patternSources: unresolvedSources,
			role,
			modelRegistry: ownRegistry,
			choices: [],
		};
	const registry = modelRegistry;
	let chat: Model<Api>[] | undefined;
	const exact = { exactOnly: true };
	const resolveSource = (source: string, role: string | undefined) => {
		const remote = remotePolicy && remotePolicySelection(remotePolicy, source, registry);
		if (remote) return remote;
		if (!registry) return undefined;
		// Role patterns follow the operator's match preferences. A caller's literal id can only
		// match exactly, or through a policy route.
		const available = (chat ??= registry.getAvailable("chat"));
		let resolution = role
			? resolveModelRoleValue(source, available, {
					roleLookup: operatorSettings,
					matchPreferences: grants.matchPreferences,
				})
			: resolveModelOverride([source], { getAvailable: () => available }, operatorSettings, exact);
		if (!resolution.model) resolution = policyRouteResolution(settings, source, registry, available) ?? resolution;
		const { model } = resolution;
		if (!model) return undefined;
		return {
			id: formatModelStringWithRouting(model),
			level: resolution.explicitThinkingLevel ? resolution.thinkingLevel : undefined,
			model,
			registry,
		};
	};
	const choices: PerCallModelChoice[] = [];
	for (const [index, candidate] of candidates.entries()) {
		const candidateRole = roles[index];
		let resolvedAny = false;
		for (const source of rolePatterns(candidate, candidateRole)) {
			const pick = resolveSource(source, candidateRole);
			if (!pick) continue;
			const { id, level } = pick;
			// The caller's own explicit `:level` (not a role value's, nor an implicit default's) outranks
			// its coarse `effort`; `:auto` names no level and leaves `effort` in charge. Approval checks
			// the effort that runs.
			const ownLevel = candidateRole
				? splitRoleAliasThinkingSuffix(candidate).level
				: implicitSetting
					? undefined
					: level;
			const callerLevel = ownLevel !== undefined && ownLevel !== AUTO_THINKING ? ownLevel : undefined;
			if (effort !== undefined && callerLevel !== undefined && callerLevel !== effort) {
				fail(
					`\`model\` ${JSON.stringify(candidate)} asks for :${callerLevel} and effort ${effort}; give one effort.`,
				);
			}
			const checkedEffort = callerLevel ?? effort ?? level;
			const check = {
				path,
				selector: candidate,
				effort: checkedEffort,
				...(implicitSetting ? { setting: implicitSetting } : {}),
			};
			let report: string | undefined;
			try {
				if ("model" in pick) {
					report = assertPerCallModelApproved(pick.model, grants, pick.registry, { ...check, log: request.log });
				} else {
					report = applyModelPolicy(settings, { ...check, model: id }, { log: request.log });
					if (pick.kind && pick.kind !== "chat") {
						throw new PerCallModelError(
							`\`model\` ${JSON.stringify(candidate)} is a ${pick.kind} model; a subagent needs a chat model.`,
						);
					}
				}
			} catch (error) {
				if (!(error instanceof PerCallModelError || error instanceof ModelPolicyError)) throw error;
				// A role value the grants do not cover (e.g. an alias to an unconfigured role) is skipped, not substituted.
				if (candidateRole) continue;
				fail(error.message);
			}
			resolvedAny = true;
			// The routed identity keeps an `@upstream` pin through dispatch.
			const pattern = formatModelSelectorValue(id, level);
			choices.push({
				pattern,
				...("model" in pick ? { model: pick.model } : {}),
				role: candidateRole,
				...(checkedEffort ? { effort: checkedEffort } : {}),
				...(report ? { report } : {}),
			});
		}
		if (resolvedAny || candidateRole || !registry) continue;
		const other = resolveModelOverride(
			[candidate],
			{ getAvailable: () => registry.getAvailable("all") },
			operatorSettings,
			exact,
		).model;
		if (other) {
			fail(`\`model\` ${JSON.stringify(candidate)} is a ${modelKind(other)} model; a subagent needs a chat model.`);
		}
		// Discovery still running may add it: keep its place in the caller's order; the executor
		// resolves it exactly and checks its approval once the refresh settles.
		if (registry.isBackgroundRefreshPending()) choices.push({ pattern: candidate });
	}
	if (choices.length === 0) {
		const subject =
			candidates.length === 1
				? `\`model\` ${JSON.stringify(candidates[0])}`
				: `any \`model\` candidate in ${JSON.stringify(candidates)}`;
		fail(
			`No available ${roles.some(Boolean) ? "approved " : ""}model matches ${subject}. Use the exact provider/model-id or a configured role, and a supported thinking level. Stop and report an unavailable model instead of substituting another or dropping \`model\`.`,
		);
	}
	// Unavailable candidates are skipped: the caller's later entries are its own fallback order.
	const seen = new Set<string>();
	const patterns: string[] = [];
	const patternSources: AgentModelPatternSource[] = [];
	for (const choice of choices) {
		patternSources.push({ pattern: choice.pattern, ...(choice.role ? { role: choice.role } : {}) });
		if (seen.has(choice.pattern)) continue;
		seen.add(choice.pattern);
		patterns.push(choice.pattern);
	}
	return { patterns, patternSources, role, modelRegistry: ownRegistry, choices };
}
