/**
 * Approval for per-call `model` selectors on task items, eval `agent()` and
 * `workpool()`).
 *
 * A model-facing selector may only pick a chat model the operator already
 * names: a configured chat role's value, the selected agent's own frontmatter
 * model (only when that agent is bundled or user-level), or the parent's live
 * model. Once `modelPolicy.models` is configured (and its mode is not off), the
 * policy alone decides, model and effort together, as it does on every other path;
 * in `mode: report` an out-of-policy pick runs and is reported instead of refused.
 * Glob values route roles as usual but never grant. Grants come from
 * {@link Settings.grantAuthority}, which leaves out project settings: a
 * repository's files are writable by the agent, so they and subagent-injected
 * settings can only narrow the result (disabled agents, `modelPolicy.select`).
 * Catalog membership, credentials, built-in role defaults, project agent
 * frontmatter, other agents' frontmatter and saved transcripts grant nothing.
 * Under `modelPolicy.fallback: within-policy` a running worker may also send to
 * concrete `retry.fallbackChains` entries (inside the policy when one is
 * configured); those are never requestable.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import type { AgentSource } from "./task-details";
import { prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import {
	applyModelPolicy,
	buildPolicyMenu,
	cfgModelPolicyFallback,
	checkModelSelection,
	isChainOnlyModel,
	policyModelKind,
	findPolicyModel,
	loadModelPolicy,
	ModelPolicyError,
	type ModelPolicyPath,
	modelPolicyActive,
	splitPolicySelector,
} from "../config/model-policy";
import { normalizeModelPatternList } from "../config/model-patterns";
import {
	expandRoleAlias,
	findOpenRouterRouteVariant,
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	type ModelMatchPreferences,
	resolveExplicitModelRole,
	resolveExactModelIdentity,
	resolveModelOverride,
	resolveModelRoleValue,
	splitRoleAliasThinkingSuffix,
} from "../config/model-resolver";
import { isKindRole } from "../config/model-roles";
import { cfgDisabledProviders } from "../config/model-settings";
import type { Settings } from "../config/settings";
import { cfgRetryFallbackChains } from "../session/settings";
import modelMenuTemplate from "../prompts/tools/model-menu.md" with { type: "text" };
import { cfgTaskDisabledAgents } from "./settings";

/**
 * Chain a single-model subagent inherits when its own model patterns supply no
 * fallbacks of their own; a `remote` job on an omp host inherits it the same way.
 * The child is pinned to a `subagent:<id>` role whose chain shadows every
 * configured role chain (`installSubagentRetryFallbackChain` in the executor),
 * so a role-alias request (`@smol`, the bundled `task` agent's `@task`) MUST
 * inherit that role's chain —
 * otherwise the pin silently re-routes the child onto the `default` role's
 * chain. Explicit model selectors keep inheriting `default`: they carry no role
 * identity, and a role that happens to be assigned the same model must not
 * capture the child's fallback routing.
 *
 * Spawn paths preserve the pre-expansion alias as `modelRole` because their
 * model patterns are already expanded. Direct callers may still supply an
 * unexpanded alias through `modelOverride` or `agent.model`; retain that
 * existing path by deriving the role only when no preserved role was supplied.
 */
export function resolveSubagentInheritedRetryFallbackChain(
	settings: Settings,
	modelRegistry: ModelRegistry,
	role: string | undefined,
): string[] | undefined {
	const configuredChains = cfgRetryFallbackChains.get(settings);
	// An explicitly emptied role chain means "no fallbacks", not "inherit
	// default" — mirrors expandDefaultRetryFallbackChains.
	const fallbackChain = (role !== undefined ? configuredChains?.[role] : undefined) ?? configuredChains?.default;
	if (!Array.isArray(fallbackChain) || !fallbackChain.every(entry => typeof entry === "string")) {
		return undefined;
	}
	const disabledProviders = new Set(cfgDisabledProviders.get(settings));
	return fallbackChain.filter(entry => {
		const resolved = resolveModelOverride([entry], modelRegistry, settings);
		return !resolved.model || !disabledProviders.has(resolved.model.provider);
	});
}

/** A per-call model request could not be dispatched or restored. */
export class PerCallModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelError";
	}
}

/** The per-call model is not an available chat model, so no grant applies. */
export class PerCallModelUnavailableError extends PerCallModelError {
	constructor(message: string) {
		super(message);
		this.name = "PerCallModelUnavailableError";
	}
}

/**
 * Inputs that grant per-call models; nothing here is persisted as a grant. `settings` is read live,
 * so configuration changes apply to the next request: its grant authority grants, while its own
 * merged view (project and subagent-injected layers included) can only narrow. Spawn snapshots the
 * agent, parent model and match preferences; cold revival snapshots the agent and preferences but
 * reads the live parent on each request.
 */
export interface PerCallModelGrants {
	settings: Settings;
	agentName: string;
	agentSource?: AgentSource;
	/** The selected agent's frontmatter `model`. */
	agentModel?: string | string[];
	/** The selected agent is no longer discovered (cold revival): its frontmatter grants nothing. */
	agentRemoved?: boolean;
	/** The parent's model at spawn, or its live model on each cold-revival request, including any `@upstream` pin. */
	parentModelPattern?: string;
	/** Spawn-time selector preferences; unrelated later model usage cannot change a grant. */
	matchPreferences?: ModelMatchPreferences;
}

type ApprovalRegistry = Pick<ModelRegistry, "getAll" | "getAvailable">;

/**
 * The one model an exact entry names: a literal catalog id wins over a `:level`
 * split, and an `@upstream` pin stays part of the identity. Undefined when the
 * entry is not an exact selector in the full catalog, including unavailable models.
 */
function exactIdentity(entry: string, catalog: Model<Api>[]): string | undefined {
	const model = resolveModelOverride([entry], { getAvailable: () => catalog }, undefined, { exactOnly: true }).model;
	return model ? formatModelStringWithRouting(model) : undefined;
}

/** A parent only grants a route that an exact selector can represent without discarding routing policy. */
export function parentModelGrantPattern(model: Model<Api>): string | undefined {
	const selector = formatModelStringWithRouting(model);
	const compat = model.compat;
	if (!compat || typeof compat !== "object") return selector;
	for (const key of ["openRouterRouting", "vercelGatewayRouting"] as const) {
		const routing: unknown = (compat as Readonly<Record<string, unknown>>)[key];
		if (routing === undefined) continue;
		if (
			!routing ||
			typeof routing !== "object" ||
			Object.keys(routing).length !== 1 ||
			!("only" in routing) ||
			!Array.isArray(routing.only) ||
			routing.only.length !== 1 ||
			typeof routing.only[0] !== "string" ||
			!routing.only[0] ||
			selector !== `${formatModelString(model)}@${routing.only[0]}`
		) {
			return undefined;
		}
	}
	return selector;
}

/**
 * The model menu the task, eval and remote descriptions render (`prompts/tools/model-menu.md`).
 * A prompt snapshot only; live dispatch approval remains authoritative.
 */
export interface PerCallModelAdvertisement {
	/** `modelPolicy.models` is configured: the menu lists canonical policy ids. */
	policy: boolean;
	/** Roles to pick by the job, each at its configured value. */
	roles: { role: string; value: string; use?: string }[];
	/** Exact ids with the levels they may run at (empty: the model's default level only). */
	models: { id: string; efforts: readonly string[] }[];
	omittedModels: number;
	/** The parent's and the selected agent's own models are also selectable (no policy configured). */
	parentModel: boolean;
	/** Out-of-menu picks are refused rather than reported (`mode: report` reports them). */
	refuses: boolean;
	/** A failing pick may walk retry-chain entries. */
	fallback: boolean;
}

const MAX_ADVERTISED_MODELS = 30;

/**
 * Operator-configured selectors that grant a per-call model. Role aliases are
 * skipped rather than expanded: a configured role's value is a grant of its
 * own, and an unconfigured role would only route through built-in defaults.
 */
function modelGrantPatterns(source: string | string[] | undefined, settings: Settings): string[] {
	const patterns = new Set<string>();
	for (const pattern of normalizeModelPatternList(source)) {
		const bare = splitRoleAliasThinkingSuffix(pattern).base.toLowerCase();
		if (bare === "default" || bare === "inherit" || resolveExplicitModelRole(pattern, settings)) continue;
		patterns.add(pattern);
	}
	return [...patterns];
}

function configuredRoleGrantPatterns(settings: Settings): { role: string; patterns: string[] }[] {
	return Object.entries(settings.getModelRoles()).flatMap(([role, value]) => {
		if (isKindRole(role)) return [];
		const patterns = modelGrantPatterns(value, settings);
		return patterns.length > 0 ? [{ role, patterns }] : [];
	});
}

interface GrantResolution {
	chat: Model<Api>[];
	catalog: Model<Api>[];
	matchPreferences?: ModelMatchPreferences;
}

/** A non-exact role value resolves by the same preferences for approval and advertisement. */
function resolveGrantPattern(
	pattern: string,
	chat: Model<Api>[],
	catalog: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
) {
	const knownLiteralId = catalog.some(candidate => candidate.id === pattern);
	const candidates = knownLiteralId ? chat.filter(candidate => candidate.id === pattern) : chat;
	return resolveModelRoleValue(pattern, candidates, { matchPreferences });
}

/** Globs never grant, even a catalog literal containing one; a literal catalog id wins over thinking suffixes. */
function grantPatternModel(
	pattern: string,
	chat: Model<Api>[],
	catalog: Model<Api>[],
	matchPreferences?: ModelMatchPreferences,
): Model<Api> | undefined {
	if (/[*?]/.test(pattern)) return undefined;
	const exact = exactIdentity(pattern, catalog);
	if (exact !== undefined) return resolveExactModelIdentity(exact, { getAvailable: () => chat });
	return resolveGrantPattern(pattern, chat, catalog, matchPreferences).model;
}

/** Settings and catalog inputs a cached grant result was computed from. */
interface ApprovalCacheKey {
	authority: Settings;
	revision: number;
	registry?: ApprovalRegistry;
	catalog?: Model<Api>[];
}

function isCurrent(cached: ApprovalCacheKey | undefined, settings: Settings, registry?: ApprovalRegistry): boolean {
	return (
		cached !== undefined &&
		cached.authority === settings.grantAuthority() &&
		cached.registry === registry &&
		cached.revision === settings.revision &&
		(cached.catalog === undefined || cached.catalog === registry?.getAll())
	);
}

interface AdvertisedGrants {
	roles: { role: string; patterns: string[] }[];
	models: { id: string; thinkingLevels: readonly string[] }[];
	omittedModels: number;
}

/** Whether startup prompt metadata must resolve a bare operator-granted model against the catalog. */
export function modelGrantAdvertisementNeedsCatalog(settings: Settings): boolean {
	return configuredRoleGrantPatterns(settings.grantAuthority()).some(({ patterns }) =>
		patterns.some(pattern => !/[*?]/.test(pattern) && !pattern.includes("/")),
	);
}

const advertisementCache = new WeakMap<Settings, ApprovalCacheKey & AdvertisedGrants>();

/**
 * Operator role selectors plus their currently available, exactly requestable chat models.
 * Globs never grant, and `@default` is never advertised as a selector (a per-call `@default` is refused).
 */
function advertisedGrants(
	settings: Settings,
	registry: ApprovalRegistry | undefined,
): ApprovalCacheKey & AdvertisedGrants {
	const authority = settings.grantAuthority();
	// Derived when the session's tools are built, before any model runs: the catalog and chat
	// roster are read only once a role pattern needs them.
	let catalog: Model<Api>[] | undefined;
	let chatModels: Model<Api>[] | undefined;
	const preferences = getModelMatchPreferences(authority);
	// Role values resolve with the same catalog and preferences as dispatch.
	const resolution: GrantResolution | undefined = registry
		? {
				get chat() {
					chatModels ??= registry.getAvailable("chat");
					return chatModels;
				},
				get catalog() {
					catalog ??= registry.getAll();
					return catalog;
				},
				matchPreferences: preferences,
			}
		: undefined;
	const models = new Map<string, AdvertisedGrants["models"][number]>();
	const roles = configuredRoleGrantPatterns(authority).flatMap(({ role, patterns }) => {
		const selectors = new Set<string>();
		const candidates = new Map<string, Model<Api>>();
		for (const pattern of patterns) {
			if (/[*?]/.test(pattern)) continue;
			if (pattern.includes("/")) selectors.add(pattern);
			if (!resolution) continue;
			const model = grantPatternModel(pattern, resolution.chat, resolution.catalog, preferences);
			if (!model) continue;
			const identity = formatModelStringWithRouting(model);
			if (!pattern.includes("/")) {
				const resolved = resolveGrantPattern(pattern, resolution.chat, resolution.catalog, preferences);
				selectors.add(
					resolved.explicitThinkingLevel && resolved.thinkingLevel
						? `${identity}:${resolved.thinkingLevel}`
						: identity,
				);
			}
			candidates.set(identity, model);
		}
		// Catalog/discovery order must not leak into the prompt.
		for (const [identity, model] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
			if (!models.has(identity))
				models.set(identity, { id: identity, thinkingLevels: [...getSupportedEfforts(model)] });
		}
		// `@default` is refused as a per-call selector; its models stay approved by exact id.
		return role !== "default" && selectors.size > 0 ? [{ role, patterns: [...selectors] }] : [];
	});
	return {
		authority,
		revision: settings.revision,
		registry,
		catalog,
		roles,
		models: [...models.values()].slice(0, MAX_ADVERTISED_MODELS),
		omittedModels: Math.max(0, models.size - MAX_ADVERTISED_MODELS),
	};
}

/**
 * The configured policy's menu: the guide's roles at their configured values, then a single hint that
 * any exact in-policy id is accepted. Enumerating every runnable chat model produced thousands of
 * prompt tokens in each description that renders the menu (task, eval, remote) for a list that was
 * truncated anyway; the policy still enforces which exact ids and levels are allowed. Non-chat kinds
 * (judge, speech, transcription, image, web) were never offered and still are not.
 */
function policyAdvertisement(settings: Settings, registry: ApprovalRegistry | undefined): PerCallModelAdvertisement {
	const policy = loadModelPolicy(settings);
	const authority = settings.grantAuthority();
	const menu = registry ? buildPolicyMenu(settings, registry, {}) : undefined;
	// Chat-ness comes from the policy's own kinds first (identical on every host), then this host's catalog;
	// without a catalog, an unclassified model with an effort list counts as chat.
	const runnable = (id: string) => {
		const row = menu?.models.find(model => model.id === id);
		if (menu && (row === undefined || !row.available)) return false;
		const kind = policyModelKind(policy, id);
		if (kind !== undefined) return kind === "chat";
		return row ? row.chat : (policy.models.get(id)?.length ?? 0) > 0;
	};
	const roles = policy.guide.flatMap(({ role, use }) => {
		const value = authority.getModelRole(role) !== undefined ? expandRoleAlias(`@${role}`, authority) : undefined;
		const first = value ? normalizeModelPatternList(value)[0] : undefined;
		if (!first) return [];
		const { identity, effort } = splitPolicySelector(policy, first);
		const entry = findPolicyModel(policy, identity);
		if (!entry || !checkModelSelection(policy, { path: "task", model: identity, effort }).allowed) return [];
		if (!runnable(entry.id)) return [];
		return [{ role, value: effort ? `${entry.id}:${effort}` : entry.id, use }];
	});
	// Keep only the runnable count for the hint; never enumerate ids into the prompt.
	let runnableCount = 0;
	for (const [id] of policy.models) {
		if (!isChainOnlyModel(policy, id) && runnable(id)) runnableCount += 1;
	}
	return {
		policy: true,
		roles,
		models: [],
		omittedModels: runnableCount,
		parentModel: false,
		refuses: policy.mode === "enforce",
		fallback: policy.fallback === "within-policy",
	};
}

/** The one menu every description that offers a per-call `model` shows (`prompts/tools/model-menu.md`). */
export function renderModelMenu(advertisement: PerCallModelAdvertisement | undefined): string {
	return advertisement ? prompt.render(modelMenuTemplate, { ...advertisement }) : "";
}

/** Prompt data, reused until the live settings or catalog change; only operator settings grant. */
export function getPerCallModelAdvertisement(
	settings: Settings,
	parentModel?: Model<Api>,
	registry?: ApprovalRegistry,
): PerCallModelAdvertisement {
	if (loadModelPolicy(settings).configured) return policyAdvertisement(settings, registry);
	let grants = advertisementCache.get(settings);
	if (!grants || !isCurrent(grants, settings, registry)) {
		grants = advertisedGrants(settings, registry);
		advertisementCache.set(settings, grants);
	}
	const parentPattern = parentModel && parentModelGrantPattern(parentModel);
	return {
		policy: false,
		roles: grants.roles.map(({ role, patterns }) => ({ role, value: patterns.join(", ") })),
		models: grants.models.map(({ id, thinkingLevels }) => ({ id, efforts: thinkingLevels })),
		omittedModels: grants.omittedModels,
		// A parent route one selector cannot name grants nothing, so the menu does not offer it.
		parentModel: parentModel === undefined || parentPattern !== undefined,
		refuses: true,
		fallback: cfgModelPolicyFallback.get(settings.grantAuthority()) === "within-policy",
	};
}

function perCallModelGrantPatterns(grants: PerCallModelGrants): string[] {
	const settings = grants.settings.grantAuthority();
	const { agentName } = grants;
	// Live settings can disable an agent the operator left enabled, never the reverse.
	const trustedAgent =
		(grants.agentSource === "bundled" || grants.agentSource === "user") &&
		!grants.agentRemoved &&
		!cfgTaskDisabledAgents.get(settings).includes(agentName) &&
		!cfgTaskDisabledAgents.get(grants.settings).includes(agentName);
	return [
		...new Set([
			...configuredRoleGrantPatterns(settings).flatMap(({ patterns }) => patterns),
			...modelGrantPatterns(trustedAgent ? grants.agentModel : undefined, settings),
			...modelGrantPatterns(grants.parentModelPattern, settings),
		]),
	];
}

/** Whether the configuration grants this model; the caller has already checked chat availability. */
function computeGranted(
	target: string,
	grants: PerCallModelGrants,
	chat: Model<Api>[],
	catalog: Model<Api>[],
): boolean {
	return perCallModelGrantPatterns(grants).some(pattern => {
		const model = grantPatternModel(pattern, chat, catalog, grants.matchPreferences);
		return model !== undefined && formatModelStringWithRouting(model) === target;
	});
}

/** Decisions per grants object, reused until settings, live parent, or catalog change. */
const decisionCache = new WeakMap<
	PerCallModelGrants,
	ApprovalCacheKey & { catalog: Model<Api>[]; parentModelPattern?: string; decisions: Map<string, boolean> }
>();

/** Whether a host-selected exact model is approved under the same grants as an explicit model. */
export function isPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): boolean {
	try {
		assertPerCallModelApproved(model, grants, registry);
		return true;
	} catch (error) {
		if (!(error instanceof PerCallModelError)) throw error;
		return false;
	}
}

/** How a per-call pick was asked for; the policy checks the effort with the model. */
export interface PerCallModelCheck {
	/** Explicit effort the call asked for: its `effort` or the selector's `:level`. */
	effort?: string;
	/** The selector as asked, for messages and the policy log. */
	selector?: string;
	/** Where the selection came from; default `task`. */
	path?: ModelPolicyPath;
	/** Log a report-mode violation; a preflight the launch repeats passes false. */
	log?: boolean;
	/** The setting that chose an implicit model (e.g. `task.agentModelOverrides.task`), named in policy findings. */
	setting?: string;
}

/**
 * Throw {@link PerCallModelError} unless `model` is an available chat model the configuration
 * approves. Under an active model policy, a report-mode violation is returned as text for the
 * caller's model report instead of thrown.
 */
export function assertPerCallModelApproved(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
	check: PerCallModelCheck = {},
): string | undefined {
	const target = formatModelStringWithRouting(model);
	const policy = loadModelPolicy(grants.settings);
	if (modelPolicyActive(policy)) {
		// A model the policy classifies is checked by that kind (in applyModelPolicy), not this host's catalog kind.
		const pool = registry.getAvailable(policyModelKind(policy, target) === undefined ? "chat" : "all");
		if (
			!pool.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), pool)
		) {
			throw new PerCallModelUnavailableError(`Per-call model ${target} is not an available chat model.`);
		}
		try {
			const violation = applyModelPolicy(
				grants.settings,
				{
					path: check.path ?? "task",
					selector: check.selector,
					model: target,
					effort: check.effort,
					...(check.setting ? { setting: check.setting } : {}),
				},
				{ log: check.log },
			);
			// The launch check already logged this model; its first dispatch must not log it again as a fallback.
			if (check.path !== "fallback" && check.log !== false) dispatchChecked(grants).add(target);
			return violation;
		} catch (error) {
			if (error instanceof ModelPolicyError) throw new PerCallModelError(error.message);
			throw error;
		}
	}
	let cache = decisionCache.get(grants);
	if (
		!cache ||
		!isCurrent(cache, grants.settings, registry) ||
		cache.parentModelPattern !== grants.parentModelPattern
	) {
		cache = {
			authority: grants.settings.grantAuthority(),
			revision: grants.settings.revision,
			registry,
			catalog: registry.getAll(),
			parentModelPattern: grants.parentModelPattern,
			decisions: new Map(),
		};
		decisionCache.set(grants, cache);
	}
	let granted = cache.decisions.get(target);
	if (granted === undefined) {
		const chat = registry.getAvailable("chat");
		// Unavailability is never cached: a login can make the model available without a settings change.
		if (
			!chat.some(candidate => candidate.provider === model.provider && candidate.id === model.id) &&
			!findOpenRouterRouteVariant(formatModelString(model), chat)
		) {
			throw new PerCallModelUnavailableError(`Per-call model ${target} is not an available chat model.`);
		}
		granted = computeGranted(target, grants, chat, cache.catalog);
		cache.decisions.set(target, granted);
	}
	if (granted) return undefined;
	throw new PerCallModelError(
		`Per-call model ${target} is not approved for agent "${grants.agentName}": use a model named by a chat role configured outside project settings, the selected agent's own frontmatter (bundled or user-level agents only), or the parent's model. Catalog or credentials alone do not approve a model.`,
	);
}

/** Concrete `retry.fallbackChains` entries; wildcard entries are relative provider swaps, not models the operator named. */
function concreteChainEntries(settings: Settings): string[] {
	return Object.entries(cfgRetryFallbackChains.get(settings))
		.filter(([key]) => !isKindRole(key))
		.flatMap(([, chain]) => (Array.isArray(chain) ? chain.filter(entry => !/[*?]/.test(entry)) : []));
}

/** Only operator-owned concrete retry-chain entries grant runtime fallback authority. */
function isRuntimeFallback(
	model: Model<Api>,
	grants: PerCallModelGrants,
	chat: Model<Api>[],
	catalog: Model<Api>[],
): boolean {
	const settings = grants.settings.grantAuthority();
	const target = formatModelStringWithRouting(model);
	return modelGrantPatterns(concreteChainEntries(settings), settings).some(pattern => {
		const candidate = grantPatternModel(pattern, chat, catalog, grants.matchPreferences);
		return candidate !== undefined && formatModelStringWithRouting(candidate) === target;
	});
}

/** Models whose policy finding is already logged, per grants: one line per model, not per request. */
const reportedDispatch = new WeakMap<PerCallModelGrants, Set<string>>();

function dispatchChecked(grants: PerCallModelGrants): Set<string> {
	let reported = reportedDispatch.get(grants);
	if (!reported) reportedDispatch.set(grants, (reported = new Set()));
	return reported;
}

/**
 * Throw unless a running worker may send to this model. Under an active model policy, any model
 * inside it (a report-mode violation is logged once and allowed); otherwise an approved model or,
 * under `modelPolicy.fallback: within-policy`, a concrete operator retry-chain entry.
 * Every request disables provider-side model fallbacks.
 */
export function assertPerCallDispatchModel(
	model: Model<Api>,
	grants: PerCallModelGrants,
	registry: ApprovalRegistry,
): void {
	if (modelPolicyActive(loadModelPolicy(grants.settings))) {
		const target = formatModelStringWithRouting(model);
		const reported = dispatchChecked(grants);
		if (assertPerCallModelApproved(model, grants, registry, { path: "fallback", log: !reported.has(target) })) {
			reported.add(target);
		}
		return;
	}
	const fallback = cfgModelPolicyFallback.get(grants.settings.grantAuthority()) === "within-policy";
	try {
		assertPerCallModelApproved(model, grants, registry);
		return;
	} catch (error) {
		if (!(error instanceof PerCallModelError) || error instanceof PerCallModelUnavailableError) throw error;
		if (!fallback) {
			throw new PerCallModelError(`${error.message} Runtime fallbacks need modelPolicy.fallback: within-policy.`);
		}
	}
	const chat = registry.getAvailable("chat");
	const target = formatModelStringWithRouting(model);
	if (isRuntimeFallback(model, grants, chat, registry.getAll())) return;
	throw new PerCallModelError(
		`Per-call subagent "${grants.agentName}" cannot send to ${target}: the model is not approved and not a concrete retry.fallbackChains entry.`,
	);
}
