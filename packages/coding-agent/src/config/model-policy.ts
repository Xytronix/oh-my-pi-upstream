/**
 * The operator's model policy: one grant set of (model, effort) pairs that every path checks before
 * a model runs. Task and eval per-call selections, implicit agent models, `omp -p` children and
 * Supervisor launches all ask {@link checkModelSelection}; roles, frontmatter, overrides and flags
 * only choose inside the set.
 *
 * The block is read through {@link Settings.grantAuthority}: project and subagent-injected layers
 * can turn per-call selection off but never grant. It is written in canonical ids and is identical on
 * every host; `routes` maps a gateway prefix (e.g. `bifrost/team-gateway/`) to the canonical id. Its keys
 * are labels only and are never matched against the hostname: every route applies on every host.
 *
 * With `modelPolicy.models` empty the policy is unconfigured: per-call selection falls back to the
 * operator's role values, trusted agent frontmatter, the parent's model and concrete retry-chain
 * entries, and the implicit and CLI paths are not checked.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { THINKING_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { getLogsDir, logger } from "@oh-my-pi/pi-utils";
import { normalizeModelPatternList } from "./model-patterns";
import { expandRoleAlias, splitRoleAliasThinkingSuffix } from "./model-resolver";
import { isKindRole } from "./model-roles";
import { register } from "./registry";
import type { Settings } from "./settings";

/** Efforts a policy entry may list, least to most intensive. */
export const MODEL_POLICY_EFFORTS: readonly string[] = ["off", ...THINKING_EFFORTS];

export const MODEL_POLICY_MODES = ["off", "report", "enforce"] as const;
export type ModelPolicyMode = (typeof MODEL_POLICY_MODES)[number];

export const MODEL_POLICY_SELECT = ["off", "eval", "on"] as const;
export type ModelPolicySelect = (typeof MODEL_POLICY_SELECT)[number];

export const MODEL_POLICY_FALLBACK = ["off", "within-policy"] as const;
export type ModelPolicyFallback = (typeof MODEL_POLICY_FALLBACK)[number];

export const MODEL_POLICY_CLI = ["off", "agent-children", "all"] as const;
export type ModelPolicyCli = (typeof MODEL_POLICY_CLI)[number];

/** Environment switch Supervisor and cron set: the CLI check applies whatever `modelPolicy.cli` says. */
export const MODEL_POLICY_ENV = "OMP_MODEL_POLICY";

function validateModels(value: unknown): void {
	if (value === undefined || value === null) return;
	if (typeof value !== "object" || Array.isArray(value)) {
		throw new Error(
			`Invalid modelPolicy.models: expected a map of model id to effort list, got ${Bun.inspect(value)}.`,
		);
	}
	for (const [id, efforts] of Object.entries(value)) {
		if (efforts === null) continue;
		if (!Array.isArray(efforts)) {
			throw new Error(`Invalid modelPolicy.models.${id}: expected a list of efforts, got ${Bun.inspect(efforts)}.`);
		}
		for (const effort of efforts) {
			if (typeof effort !== "string" || !MODEL_POLICY_EFFORTS.includes(effort.toLowerCase())) {
				throw new Error(
					`Invalid modelPolicy.models.${id}: ${Bun.inspect(effort)} is not one of ${MODEL_POLICY_EFFORTS.join(", ")}.`,
				);
			}
		}
	}
}

function validateStringRecord(id: string): (value: unknown) => void {
	return value => {
		if (value === undefined || value === null) return;
		if (typeof value !== "object" || Array.isArray(value)) {
			throw new Error(`Invalid ${id}: expected a map of strings, got ${Bun.inspect(value)}.`);
		}
		for (const [key, entry] of Object.entries(value)) {
			if (typeof entry !== "string") {
				throw new Error(`Invalid ${id}.${key}: expected a string, got ${Bun.inspect(entry)}.`);
			}
		}
	};
}

export const cfgModelPolicyMode = register({
	id: "modelPolicy.mode",
	type: "enum",
	values: MODEL_POLICY_MODES,
	default: "enforce",
	ui: {
		tab: "tasks",
		group: "Model Policy",
		label: "Model Policy Mode",
		description:
			"What happens when a model or effort outside modelPolicy.models is selected on any path (task, eval, implicit agent models, omp -p children, Supervisor). Has no effect while modelPolicy.models is empty.",
		options: [
			{ value: "off", label: "Off", description: "Do not check the policy" },
			{ value: "report", label: "Report", description: "Run it, log the violation and report it to the caller" },
			{ value: "enforce", label: "Enforce", description: "Refuse it and show the allowed models" },
		],
	},
});

export const cfgModelPolicyRoutes = register({
	id: "modelPolicy.routes",
	type: "record",
	default: {} as Readonly<Record<string, string>>,
	validate: validateStringRecord("modelPolicy.routes"),
});

export const cfgModelPolicyModels = register({
	id: "modelPolicy.models",
	type: "record",
	default: {} as Readonly<Record<string, readonly string[] | null>>,
	validate: validateModels,
});

export const cfgModelPolicyGuide = register({
	id: "modelPolicy.guide",
	type: "record",
	default: {} as Readonly<Record<string, string>>,
	validate: validateStringRecord("modelPolicy.guide"),
});

export const cfgModelPolicySelect = register({
	id: "modelPolicy.select",
	type: "enum",
	values: MODEL_POLICY_SELECT,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Model Policy",
		label: "Per-Call Model",
		description:
			"Whether a subagent call may pick its model with an exact provider/model-id[@upstream][:level], a configured @role[:level], or an ordered list of them. Only models inside the model policy are accepted. Project settings can turn it off but not on.",
		options: [
			{ value: "off", label: "Off", description: "Reject `model` on task items and eval agent()/workpool()" },
			{ value: "eval", label: "Eval only", description: "Accept `model` in eval agent() and workpool() only" },
			{ value: "on", label: "On", description: "Accept `model` on task items and in eval agent()/workpool()" },
		],
	},
});

export const cfgModelPolicyFallback = register({
	id: "modelPolicy.fallback",
	type: "enum",
	values: MODEL_POLICY_FALLBACK,
	default: "off",
	ui: {
		tab: "tasks",
		group: "Model Policy",
		label: "Per-Call Fallback",
		description:
			"Whether a subagent that picked its model per call may walk retry.fallbackChains entries inside the model policy when that model fails.",
		options: [
			{ value: "off", label: "Off", description: "A failing per-call model fails the subagent" },
			{
				value: "within-policy",
				label: "Within policy",
				description: "Walk retry chain entries that are inside the model policy",
			},
		],
	},
});

export const cfgModelPolicyCli = register({
	id: "modelPolicy.cli",
	type: "enum",
	values: MODEL_POLICY_CLI,
	default: "agent-children",
	ui: {
		tab: "tasks",
		group: "Model Policy",
		label: "CLI Model Policy",
		description: `When \`omp -p\` and \`--mode rpc\` check --model and --thinking against the model policy. ${MODEL_POLICY_ENV}=enforce in the environment always applies it.`,
		options: [
			{ value: "off", label: "Off", description: "Never check the CLI model" },
			{
				value: "agent-children",
				label: "Agent children",
				description: "Check when an agent's bash tool started omp (PI_TOOL_CALL_ID is set)",
			},
			{ value: "all", label: "All", description: "Check every CLI invocation" },
		],
	},
});

export const cfgModelPolicyChainOnly = register({
	id: "modelPolicy.chainOnly",
	type: "array",
	default: [] as string[],
	validate: (value: unknown) => {
		if (value === undefined || value === null) return;
		if (!Array.isArray(value) || value.some(entry => typeof entry !== "string")) {
			throw new Error(`Invalid modelPolicy.chainOnly: expected a list of model ids, got ${Bun.inspect(value)}.`);
		}
	},
});

export const cfgModelPolicyKinds = register({
	id: "modelPolicy.kinds",
	type: "record",
	default: {} as Readonly<Record<string, string>>,
	validate: validateStringRecord("modelPolicy.kinds"),
});

/** The policy as the operator wrote it, normalized. */
export interface ModelPolicy {
	/** `models` is non-empty: every path checks it. */
	readonly configured: boolean;
	readonly mode: ModelPolicyMode;
	/** Route prefixes that map a host-local id to its canonical id, longest first. */
	readonly routes: readonly string[];
	/** Id as written (canonical or literal) to the explicit efforts it may run at; empty = default effort only. */
	readonly models: ReadonlyMap<string, readonly string[]>;
	/** Roles advertised to models, in configured order, with their one-line use. */
	readonly guide: readonly { role: string; use: string }[];
	readonly select: ModelPolicySelect;
	readonly fallback: ModelPolicyFallback;
	readonly cli: ModelPolicyCli;
	/**
	 * Canonical ids of `models` entries that run only as role values and fallback-chain targets:
	 * never offered in the menu, and a violation when a per-call request (task, eval,
	 * `omp -p`, Supervisor) selects them.
	 */
	readonly chainOnly: ReadonlySet<string>;
	/**
	 * Canonical id to model kind (`chat`, `judge`, `tts`, `stt`, `image`, `web`, ...), recorded from
	 * the source host's catalog so every host classifies the policy's models alike. Ids it leaves
	 * out fall back to this host's catalog.
	 */
	readonly kinds: ReadonlyMap<string, string>;
}

const SELECT_RANK: Record<ModelPolicySelect, number> = { off: 0, eval: 1, on: 2 };

const policyCache = new WeakMap<Settings, { revision: number; liveRevision: number; policy: ModelPolicy }>();

/**
 * The model policy for these settings. Grants come only from the operator's layers; the live
 * view (project and subagent-injected layers) can only narrow `select`.
 */
export function loadModelPolicy(settings: Settings): ModelPolicy {
	const authority = settings.grantAuthority();
	const cached = policyCache.get(authority);
	if (cached && cached.revision === authority.revision && cached.liveRevision === settings.revision) {
		return cached.policy;
	}
	const models = new Map<string, readonly string[]>();
	for (const [id, efforts] of Object.entries(cfgModelPolicyModels.get(authority))) {
		const trimmed = id.trim();
		if (!trimmed) continue;
		const list = [...new Set((efforts ?? []).map(effort => effort.toLowerCase()))].sort(
			(a, b) => MODEL_POLICY_EFFORTS.indexOf(a) - MODEL_POLICY_EFFORTS.indexOf(b),
		);
		models.set(trimmed, list);
	}
	const routes = [
		...new Set(
			Object.values(cfgModelPolicyRoutes.get(authority))
				.map(prefix => prefix.trim())
				.filter(Boolean),
		),
	].sort((a, b) => b.length - a.length);
	const operatorSelect = cfgModelPolicySelect.get(authority);
	const liveSelect = cfgModelPolicySelect.get(settings);
	const policy: ModelPolicy = {
		configured: models.size > 0,
		mode: cfgModelPolicyMode.get(authority),
		routes,
		models,
		guide: Object.entries(cfgModelPolicyGuide.get(authority))
			.filter(([role, use]) => role.trim() && use.trim())
			.map(([role, use]) => ({ role: role.trim().replace(/^@/, ""), use: use.trim() })),
		select: SELECT_RANK[liveSelect] < SELECT_RANK[operatorSelect] ? liveSelect : operatorSelect,
		fallback: cfgModelPolicyFallback.get(authority),
		cli: cfgModelPolicyCli.get(authority),
		chainOnly: new Set(
			cfgModelPolicyChainOnly
				.get(authority)
				.map(id => canonicalModelId(id.trim(), routes))
				.filter(Boolean),
		),
		kinds: new Map(
			Object.entries(cfgModelPolicyKinds.get(authority))
				.map(([id, kind]): [string, string] => [canonicalModelId(id.trim(), routes), kind.trim().toLowerCase()])
				.filter(([id, kind]) => id && kind),
		),
	};
	policyCache.set(authority, { revision: authority.revision, liveRevision: settings.revision, policy });
	return policy;
}

/**
 * Persist `id`'s grant to the Global config, its efforts lowercased in policy order (`undefined`
 * revokes it). Grants are read from the operator's layers only, so no other layer is offered.
 */
export function setModelPolicyGrant(settings: Settings, id: string, efforts: readonly string[] | undefined): void {
	const list =
		efforts &&
		[...new Set(efforts.map(effort => effort.toLowerCase()))].sort(
			(a, b) => MODEL_POLICY_EFFORTS.indexOf(a) - MODEL_POLICY_EFFORTS.indexOf(b),
		);
	cfgModelPolicyModels.setEntry(settings, id, list);
}

/**
 * Add `id` to the Global `modelPolicy.chainOnly` list, or drop every spelling of it there (a
 * routed id names the same model as its canonical one).
 */
export function setModelPolicyChainOnly(settings: Settings, id: string, chainOnly: boolean): void {
	if (chainOnly) {
		cfgModelPolicyChainOnly.setMember(settings, id, { member: true });
		return;
	}
	const routes = loadModelPolicy(settings).routes;
	const canonical = canonicalModelId(id, routes);
	for (const entry of cfgModelPolicyChainOnly.get(settings.grantAuthority())) {
		if (canonicalModelId(entry.trim(), routes) === canonical)
			cfgModelPolicyChainOnly.setMember(settings, entry, { member: false });
	}
}

/** Whether per-call `model` is accepted for this invocation kind. */
export function modelPolicySelectEnabled(settings: Settings, invocationKind: "task" | "eval"): boolean {
	const select = loadModelPolicy(settings).select;
	return select === "on" || (select === "eval" && invocationKind === "eval");
}

/** Whether checks on this policy can refuse or report anything. */
export function modelPolicyActive(policy: ModelPolicy): boolean {
	return policy.configured && policy.mode !== "off";
}

/** `bifrost/team-gateway/anthropic/claude-opus-5-5` -> `anthropic/claude-opus-5-5` when the prefix is a route. */
export function canonicalModelId(identity: string, routes: readonly string[]): string {
	for (const prefix of routes) {
		if (identity.length > prefix.length && identity.startsWith(prefix)) return identity.slice(prefix.length);
	}
	return identity;
}

/** The policy entry naming this `provider/id` identity, directly or through a route. */
export function findPolicyModel(
	policy: ModelPolicy,
	identity: string,
): { id: string; efforts: readonly string[] } | undefined {
	const literal = policy.models.get(identity);
	if (literal) return { id: identity, efforts: literal };
	const canonical = canonicalModelId(identity, policy.routes);
	for (const [id, efforts] of policy.models) {
		if (canonicalModelId(id, policy.routes) === canonical) return { id, efforts };
	}
	return undefined;
}

/**
 * Split `provider/id[:effort]` into its identity and explicit effort. A literal policy id wins over
 * a suffix split, so ids such as `.../sample-reasoner:free` stay whole.
 */
export function splitPolicySelector(policy: ModelPolicy, selector: string): { identity: string; effort?: string } {
	const trimmed = selector.trim();
	if (findPolicyModel(policy, trimmed)) return { identity: trimmed };
	const colon = trimmed.lastIndexOf(":");
	if (colon > trimmed.indexOf("/")) {
		const suffix = trimmed.slice(colon + 1).toLowerCase();
		if (MODEL_POLICY_EFFORTS.includes(suffix) || suffix === "auto" || suffix === "inherit") {
			return { identity: trimmed.slice(0, colon), effort: suffix };
		}
	}
	return { identity: trimmed };
}

/** Where a selection came from; reported in violations and logs. */
export type ModelPolicyPath = "task" | "eval" | "implicit" | "fallback" | "cli" | "supervisor";

export interface ModelSelection {
	path: ModelPolicyPath;
	/** What the caller asked for, e.g. `@smol:low`; used in messages only. */
	selector?: string;
	/** The `provider/id` that would run. */
	model: string;
	/** Explicitly requested effort; undefined, `auto` and `inherit` mean the model or role default. */
	effort?: string;
	/** A fault in the selector itself (unknown role, two different efforts): always a violation. */
	problem?: string;
	/** The setting that chose an implicit model (e.g. `task.agentModelOverrides.designer`), named in refusals. */
	setting?: string;
	/** The effort the caller asked for itself (`thinking` or the selector's `:level`), without a role's own level. */
	requestedEffort?: string;
}

export type ModelPolicyVerdict = { allowed: true } | { allowed: false; reason: string };

function isExplicitEffort(effort: string | undefined): effort is string {
	return effort !== undefined && effort !== "auto" && effort !== "inherit";
}

/** Paths where a caller picks the model itself; a chain-only model is not theirs to pick. */
const PER_CALL_PATHS: ReadonlySet<ModelPolicyPath> = new Set(["task", "eval", "cli", "supervisor"]);

/** Whether the policy entry `id` is chain-only (role values and fallback targets, never a per-call pick). */
export function isChainOnlyModel(policy: ModelPolicy, id: string): boolean {
	return policy.chainOnly.has(canonicalModelId(id, policy.routes));
}

/** The kind the policy records for `id` (canonical or route form), or undefined when it does not classify it. */
export function policyModelKind(policy: ModelPolicy, id: string): string | undefined {
	return policy.kinds.get(canonicalModelId(id, policy.routes));
}

/**
 * The single rule: allowed iff the model is in `models`, an explicit effort is in its list, and a
 * per-call path did not pick a chain-only model.
 */
export function checkModelSelection(policy: ModelPolicy, selection: ModelSelection): ModelPolicyVerdict {
	if (!policy.configured) return { allowed: true };
	if (selection.problem) return { allowed: false, reason: selection.problem };
	const entry = findPolicyModel(policy, selection.model);
	if (!entry) return { allowed: false, reason: `${selection.model} is not in modelPolicy.models` };
	if (PER_CALL_PATHS.has(selection.path)) {
		const kind = policyModelKind(policy, entry.id);
		if (kind !== undefined && kind !== "chat") {
			return {
				allowed: false,
				reason: `${entry.id} is a ${kind} model in modelPolicy; an agent needs a chat model`,
			};
		}
	}
	if (PER_CALL_PATHS.has(selection.path) && isChainOnlyModel(policy, entry.id)) {
		return {
			allowed: false,
			reason: `${entry.id} is chain-only in modelPolicy (role values and fallbacks only, never a per-call pick)`,
		};
	}
	const effort = selection.effort?.toLowerCase();
	if (!isExplicitEffort(effort) || entry.efforts.includes(effort)) return { allowed: true };
	return {
		allowed: false,
		reason:
			entry.efforts.length > 0
				? `effort ${effort} is not allowed for ${entry.id} (allowed: ${entry.efforts.join("|")})`
				: `${entry.id} runs only at its default effort, not ${effort}`,
	};
}

/**
 * The effort a fallback hop runs at when the request carried `requested`: the level itself when the
 * target's list has it, else the nearest listed level below it, else the lowest listed level above.
 * An empty list means the model's default effort only (undefined); a non-effort request (`auto`,
 * `inherit`) is kept as is.
 */
export function nearestPolicyEffort(efforts: readonly string[], requested: string): string | undefined {
	const wanted = requested.toLowerCase();
	const rank = MODEL_POLICY_EFFORTS.indexOf(wanted);
	if (rank < 0 || efforts.includes(wanted)) return requested;
	if (efforts.length === 0) return undefined;
	const below = efforts.filter(effort => MODEL_POLICY_EFFORTS.indexOf(effort) < rank);
	if (below.length > 0) return below[below.length - 1];
	return efforts.find(effort => MODEL_POLICY_EFFORTS.indexOf(effort) > rank);
}

/** A selection was refused under `mode: enforce`; the message carries the menu. */
export class ModelPolicyError extends Error {
	constructor(
		message: string,
		readonly reason: string,
		readonly menu: string,
		/** The refused selection as described in the message, e.g. `@smol:low (factory-droid/claude-haiku-5-5:low)`. */
		readonly subject: string,
	) {
		super(message);
		this.name = "ModelPolicyError";
	}
}

/**
 * Whether `omp`'s own `--model`/`--thinking` (or `@default`) are checked: `cli: all`, or
 * `cli: agent-children` with `PI_TOOL_CALL_ID` set (an agent's bash tool started it), or
 * `OMP_MODEL_POLICY=enforce` (Supervisor and cron). `mode` still decides refuse or report.
 */
export function cliModelPolicyApplies(settings: Settings, env: NodeJS.ProcessEnv = process.env): boolean {
	const policy = loadModelPolicy(settings);
	if (!modelPolicyActive(policy)) return false;
	if (env[MODEL_POLICY_ENV]?.trim().toLowerCase() === "enforce") return true;
	return policy.cli === "all" || (policy.cli === "agent-children" && Boolean(env.PI_TOOL_CALL_ID?.trim()));
}

function describeSelection(selection: ModelSelection): string {
	const requested = selection.selector?.trim();
	const ran = isExplicitEffort(selection.effort) ? `${selection.model}:${selection.effort}` : selection.model;
	const subject = requested && requested !== ran ? `${requested} (${ran})` : ran;
	return selection.setting ? `${subject} from ${selection.setting}` : subject;
}

/**
 * Append one violation to the policy log; logging never fails the caller. A `remote` launch on an
 * agent backend also logs what the Supervisor found, since only it knows the vendor's model.
 */
export function recordModelPolicyViolation(
	selection: ModelSelection,
	reason: string,
	mode: ModelPolicyMode,
	action: "reported" | "refused",
): void {
	const record = {
		ts: new Date().toISOString(),
		path: selection.path,
		selector: selection.selector,
		...(selection.setting ? { setting: selection.setting } : {}),
		model: selection.model,
		effort: selection.effort,
		reason,
		mode,
		action,
		pid: process.pid,
	};
	logger.warn("modelPolicy violation", record);
	try {
		const dir = getLogsDir();
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, "model-policy.jsonl"), `${JSON.stringify(record)}\n`);
	} catch (error) {
		logger.debug("modelPolicy: could not append to model-policy.jsonl", { error: String(error) });
	}
}

/**
 * Check a selection against the operator's policy. In-policy, unconfigured or `mode: off`: returns
 * undefined. `mode: report`: returns the violation text for the caller's report and, unless `log`
 * is false (a preflight the launch will repeat), logs it. `mode: enforce`: logs and throws
 * {@link ModelPolicyError} with the menu.
 */
export function applyModelPolicy(
	settings: Settings,
	selection: ModelSelection,
	options: { log?: boolean } = {},
): string | undefined {
	const policy = loadModelPolicy(settings);
	if (!modelPolicyActive(policy)) return undefined;
	const verdict = checkModelSelection(policy, selection);
	if (verdict.allowed) return undefined;
	const subject = describeSelection(selection);
	if (policy.mode === "enforce") {
		recordModelPolicyViolation(selection, verdict.reason, policy.mode, "refused");
		const menu = policyMenu(settings);
		throw new ModelPolicyError(
			`Model ${subject} refused by modelPolicy: ${verdict.reason}.\n${menu}`,
			verdict.reason,
			menu,
			subject,
		);
	}
	if (options.log !== false) recordModelPolicyViolation(selection, verdict.reason, policy.mode, "reported");
	return `${subject}: ${verdict.reason}`;
}

/**
 * The selection a selector names, from configuration alone (no catalog): what `omp -p --model`,
 * Supervisor and the cross-path tests check. An omitted selector is `@default`. A role resolves
 * through its configured value; its own `:level` counts as requested, like the level it runs at.
 * A `:level` suffix and a separate `thinking` that differ are a fault, not a choice.
 */
export function resolvePolicySelection(
	settings: Settings,
	path: ModelPolicyPath,
	selector: string | undefined,
	thinking?: string,
): ModelSelection {
	const policy = loadModelPolicy(settings);
	const authority = settings.grantAuthority();
	const requested = selector?.trim() || "@default";
	const explicit = thinking?.trim().toLowerCase() || undefined;
	let identity: string;
	let suffix: string | undefined;
	let roleEffort: string | undefined;
	if (requested.startsWith("@")) {
		const { base, level } = splitRoleAliasThinkingSuffix(requested);
		suffix = level;
		const role = base.slice(1);
		const value = authority.getModelRole(role);
		const first = value?.trim() ? concretePatterns(expandRoleAlias(`@${role}`, authority))[0] : undefined;
		if (!first) {
			return { path, selector: requested, model: requested, problem: `role @${role} has no modelRoles entry` };
		}
		({ identity, effort: roleEffort } = splitPolicySelector(policy, first));
	} else {
		({ identity, effort: suffix } = splitPolicySelector(policy, requested));
	}
	const requestedEffort = explicit ?? suffix;
	const selection: ModelSelection = {
		path,
		selector: requested,
		model: identity,
		effort: requestedEffort ?? roleEffort,
		...(requestedEffort && isExplicitEffort(requestedEffort) ? { requestedEffort } : {}),
	};
	if (
		explicit &&
		suffix &&
		isExplicitEffort(explicit) &&
		isExplicitEffort(suffix) &&
		explicit !== suffix.toLowerCase()
	) {
		selection.problem = `the :${suffix} suffix and thinking ${explicit} differ`;
	}
	return selection;
}

/**
 * Plain-text menu from the configuration alone: advertised roles with their current values, then the
 * granted models with their efforts. Used in refusals, where no catalog is at hand.
 */
export function policyMenu(settings: Settings): string {
	const policy = loadModelPolicy(settings);
	const authority = settings.grantAuthority();
	const lines = ["Allowed by modelPolicy:"];
	for (const { role, use } of policy.guide) {
		const value = authority.getModelRole(role) !== undefined ? expandRoleAlias(`@${role}`, authority) : undefined;
		lines.push(`- \`@${role}\`${value ? ` ${value}` : ""}: ${use}`);
	}
	const models = [...policy.models]
		.filter(([id]) => !isChainOnlyModel(policy, id))
		.map(([id, efforts]) => `\`${id}\` (${efforts.length > 0 ? efforts.join("|") : "default effort"})`);
	if (models.length > 0) lines.push(`Models: ${models.join(", ")}.`);
	return lines.join("\n");
}

/** One granted model as this host can run it. */
export interface PolicyMenuModel {
	/** Canonical id as the policy names it. */
	id: string;
	/** This host's selector for it (equals `id` when the host reaches it directly). */
	route: string;
	/** Explicit efforts allowed; empty means the model's default effort only. */
	efforts: string[];
	/** A credentialed model exists for the route on this host. */
	available: boolean;
	/** The route is a chat model, so an agent can be spawned on it. */
	chat: boolean;
	/** Runs only as a role value or fallback target: never offered, refused as a per-call pick. */
	chainOnly?: boolean;
}

export interface PolicyMenuRole {
	role: string;
	/** Canonical id of the role's first value. */
	model?: string;
	route?: string;
	/** The role value's `:level`, when it has one. */
	effort?: string;
	inPolicy: boolean;
	/** One-line use, only for roles the policy advertises. */
	guide?: string;
}

/** This host's resolved menu: `omp models --policy --json`, the prompt menu and Supervisor's validator. */
export interface PolicyMenu {
	configured: boolean;
	mode: ModelPolicyMode;
	select: ModelPolicySelect;
	fallback: ModelPolicyFallback;
	cli: ModelPolicyCli;
	models: PolicyMenuModel[];
	roles: PolicyMenuRole[];
	warnings: string[];
}

type MenuRegistry = { getAvailable(kind?: "all"): Model<Api>[]; getAll(kind?: "all"): Model<Api>[] };

/**
 * The local model a policy id names, directly or through a route. A credentialed route wins over an
 * uncredentialed one (a follower lists `anthropic/...` but runs it as `bifrost/team-gateway/anthropic/...`),
 * then the literal id over a routed one.
 */
export function localModel(
	policy: ModelPolicy,
	id: string,
	models: readonly Model<Api>[],
	available: ReadonlySet<string>,
): Model<Api> | undefined {
	const canonical = canonicalModelId(id, policy.routes);
	const matches = models.filter(
		model => canonicalModelId(`${model.provider}/${model.id}`, policy.routes) === canonical,
	);
	const rank = (model: Model<Api>) => {
		const selector = `${model.provider}/${model.id}`;
		return (available.has(selector) ? 0 : 2) + (selector === id ? 0 : 1);
	};
	return matches.sort((a, b) => rank(a) - rank(b))[0];
}

/**
 * Resolve the policy against this host's catalog. While the policy is unconfigured, the menu lists
 * the operator's chat role values at every effort their models support, which is what per-call
 * selection grants in that state.
 */
export function buildPolicyMenu(
	settings: Settings,
	registry: MenuRegistry,
	chains: Readonly<Record<string, unknown>>,
): PolicyMenu {
	const policy = loadModelPolicy(settings);
	const authority = settings.grantAuthority();
	const catalog = registry.getAll("all");
	const available = new Set(registry.getAvailable("all").map(model => `${model.provider}/${model.id}`));
	const guide = new Map(policy.guide.map(({ role, use }) => [role, use]));
	const roles: PolicyMenuRole[] = [];
	const derived = new Map<string, string[]>();
	for (const role of Object.keys(authority.getModelRoles())) {
		if (isKindRole(role)) continue;
		const pattern = concretePatterns(expandRoleAlias(`@${role}`, authority))[0];
		if (!pattern) continue;
		const { identity, effort } = splitPolicySelector(policy, pattern);
		const model = localModel(policy, identity, catalog, available);
		const entry = findPolicyModel(policy, identity);
		const verdict = checkModelSelection(policy, { path: "implicit", model: identity, effort });
		roles.push({
			role,
			model: entry?.id ?? canonicalModelId(identity, policy.routes),
			route: model ? `${model.provider}/${model.id}` : identity,
			...(effort ? { effort } : {}),
			inPolicy: verdict.allowed,
			...(guide.has(role) ? { guide: guide.get(role) } : {}),
		});
		if (!policy.configured && model && modelKind(model) === "chat") {
			derived.set(identity, [...getSupportedEfforts(model)]);
		}
	}
	const entries: [string, readonly string[]][] = policy.configured ? [...policy.models] : [...derived];
	const models = entries.map(([id, efforts]): PolicyMenuModel => {
		const model = localModel(policy, id, catalog, available);
		const route = model ? `${model.provider}/${model.id}` : id;
		return {
			id,
			route,
			efforts: [...efforts],
			available: available.has(route),
			// The policy's kind wins, so every host classifies its models alike; the catalog decides only ids it leaves out.
			chat: (policyModelKind(policy, id) ?? (model ? modelKind(model) : undefined)) === "chat",
			...(isChainOnlyModel(policy, id) ? { chainOnly: true } : {}),
		};
	});
	return {
		configured: policy.configured,
		mode: policy.mode,
		select: policy.select,
		fallback: policy.fallback,
		cli: policy.cli,
		models,
		roles,
		warnings: modelPolicyConfigWarnings(settings, chains),
	};
}

/** Each pattern of a role value or chain entry, with globs and role aliases left out. */
function concretePatterns(value: string | string[] | undefined): string[] {
	return normalizeModelPatternList(value).filter(pattern => !/[*?]/.test(pattern) && !pattern.startsWith("@"));
}

/**
 * Configured role values and retry-chain entries that the policy would not let run, for the
 * startup warning. Empty while the policy is unconfigured.
 */
export function modelPolicyConfigWarnings(settings: Settings, chains: Readonly<Record<string, unknown>>): string[] {
	const policy = loadModelPolicy(settings);
	if (!policy.configured) return [];
	const authority = settings.grantAuthority();
	const warnings: string[] = [];
	const check = (where: string, pattern: string) => {
		const { identity, effort } = splitPolicySelector(policy, pattern);
		const verdict = checkModelSelection(policy, { path: "implicit", model: identity, effort });
		if (!verdict.allowed) warnings.push(`${where} ${pattern}: ${verdict.reason}`);
	};
	for (const [role, value] of Object.entries(authority.getModelRoles())) {
		if (isKindRole(role)) continue;
		for (const pattern of concretePatterns(value)) check(`modelRoles.${role}`, pattern);
	}
	for (const [key, chain] of Object.entries(chains)) {
		if (isKindRole(key) || !Array.isArray(chain)) continue;
		for (const entry of chain) {
			if (typeof entry === "string")
				for (const pattern of concretePatterns(entry)) check(`retry.fallbackChains.${key}`, pattern);
		}
	}
	return warnings;
}
