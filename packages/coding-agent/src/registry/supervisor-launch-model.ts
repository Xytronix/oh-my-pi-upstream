/**
 * The model a `remote` launch sends. The session's per-call `model`, or without one the model the
 * task tool gives its default subagent, resolves here under this session's grants and modelPolicy
 * through the task tool's own resolver, then is written the way the destination reads it.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	canonicalModelId,
	checkModelSelection,
	findPolicyModel,
	loadModelPolicy,
	MODEL_POLICY_EFFORTS,
	recordModelPolicyViolation,
	modelPolicyActive,
	splitPolicySelector,
} from "../config/model-policy";
import type { ModelRegistry } from "../config/model-registry";
import {
	formatModelString,
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveEffectiveAgentModelSelection,
	resolveExplicitModelRole,
	resolveModelOverride,
} from "../config/model-resolver";
import type { Settings } from "../config/settings";
import { getBundledAgent } from "../task/agents";
import {
	parentModelGrantPattern,
	type PerCallModelGrants,
	resolveSubagentInheritedRetryFallbackChain,
} from "../task/model-approval";
import {
	type PerCallModelChoice,
	policyRouteResolution,
	remotePolicySelection,
	resolvePerCallModel,
} from "../task/per-call-model";
import { cfgTaskAgentModelOverrides } from "../task/settings";
import type { AgentDefinition } from "../task/types";

/** The agent a `remote` job stands in for: the task tool's default worker. */
const REMOTE_AGENT = "task";

/** The agent whose default model a launch without `model` runs. */
export type SupervisorLaunchAgent = Pick<AgentDefinition, "name" | "model" | "source">;

/**
 * What runs a `remote` job: an omp host (the per-call menu applies), Claude Code cloud (Anthropic's
 * Claude models under their session ids) or another vendor's agent, which picks among its own
 * models and is checked by the Supervisor against the caller's model policy.
 */
export type SupervisorDestination = { kind: "omp" } | { kind: "claude-code" } | { kind: "vendor"; transport: string };

/** A `remote` model the session may not launch; the message says why. */
export class SupervisorLaunchModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SupervisorLaunchModelError";
	}
}

/** A launch target as `machines` lists it: what runs its jobs, and whether a finished job can continue there. */
export interface SupervisorMachine {
	destination: SupervisorDestination;
	resume: boolean;
}

/** A machine `machines` did not list (an older Supervisor, or one the caller may not see): an omp host, checked there. */
export const UNLISTED_SUPERVISOR_MACHINE: SupervisorMachine = { destination: { kind: "omp" }, resume: true };

/** Launch targets by id, and the default one, from a `machines` payload. */
export function parseSupervisorMachines(payload: Record<string, unknown> | undefined): {
	byId: Map<string, SupervisorMachine>;
	defaultId?: string;
} {
	const byId = new Map<string, SupervisorMachine>();
	let defaultId: string | undefined;
	for (const row of Array.isArray(payload?.machines) ? payload.machines : []) {
		if (!isRecord(row) || typeof row.id !== "string") continue;
		const capabilities = isRecord(row.capabilities) ? row.capabilities : {};
		const launch = isRecord(capabilities.launch) ? capabilities.launch : {};
		const transport = typeof launch.transport === "string" ? launch.transport : "";
		// Only an agent backend row carries backend capabilities; its transport names the vendor.
		const destination: SupervisorDestination = !isRecord(capabilities.backend)
			? { kind: "omp" }
			: transport === "claude-code"
				? { kind: "claude-code" }
				: { kind: "vendor", transport };
		byId.set(row.id, {
			destination,
			resume: Array.isArray(launch.modes) && launch.modes.includes("resume"),
		});
		if (row.default === true) defaultId = row.id;
	}
	return { byId, defaultId };
}

export interface SupervisorLaunchModelSession {
	settings: Settings;
	modelRegistry?: ModelRegistry;
	taskDepth?: number;
	getActiveModel?: () => Model<Api> | undefined;
	getActiveModelString?: () => string | undefined;
	getActiveModelSelector?: () => string | undefined;
	getModelString?: () => string | undefined;
}

export interface SupervisorLaunchModel {
	/** The `model` argument; undefined leaves the pick to the destination. */
	model?: string;
	/** The `thinking` argument, only for a destination that takes the effort apart from the model. */
	thinking?: string;
	/** The `fallback` argument with every selector resolved. */
	fallback?: string;
	/** Report-mode policy findings, already logged, to show with the receipt. */
	reports: string[];
}

const ANTHROPIC_CLAUDE = /^anthropic\/(claude-[^/\s:]+)$/;

function fail(message: string): never {
	throw new SupervisorLaunchModelError(message);
}

/**
 * The model id a choice is sent as: the policy's canonical id while a policy is configured (every
 * host reaches it through its own route), else this host's routed id; and the effort that ran
 * through approval, or the unresolved pattern's own `:level`.
 */
function wireModel(settings: Settings, choice: PerCallModelChoice): { id: string; effort?: string } {
	const policy = loadModelPolicy(settings);
	const split = splitPolicySelector(policy, choice.pattern);
	const effort = choice.effort ?? split.effort;
	const local = choice.model ? formatModelString(choice.model) : split.identity;
	const id = policy.configured
		? (findPolicyModel(policy, local)?.id ?? canonicalModelId(local, policy.routes))
		: choice.model
			? formatModelStringWithRouting(choice.model)
			: split.identity;
	return effort && effort !== "auto" && effort !== "inherit" ? { id, effort } : { id };
}

/**
 * Resolve one launch's `model`, `thinking` and `fallback` for `destination`. Policy findings in
 * `mode: report` are logged and returned; refusals throw {@link SupervisorLaunchModelError}.
 */
export async function resolveSupervisorLaunchModel(
	session: SupervisorLaunchModelSession,
	destination: SupervisorDestination,
	request: {
		model?: string;
		thinking?: string;
		fallback?: string;
		/** Without a model, send the default model of `agent` (the task tool's default worker unless given); else the destination decides (a resume, a schedule). */
		defaultModel: boolean;
		agent?: SupervisorLaunchAgent;
	},
): Promise<SupervisorLaunchModel> {
	const requested = request.model?.trim() || undefined;
	const fallback = request.fallback?.trim() || undefined;
	if (destination.kind === "vendor") {
		// A vendor agent's model is its own mode, not an omp model: the Supervisor maps it
		// (machines.json policy.model_ids) and checks it against the caller's policy.
		return {
			...(requested ? { model: requested } : {}),
			...(request.thinking?.trim() ? { thinking: request.thinking.trim() } : {}),
			...(fallback ? { fallback } : {}),
			reports: [],
		};
	}
	const thinking = request.thinking?.trim().toLowerCase() || undefined;
	const effort = thinking === "auto" || thinking === "inherit" ? undefined : thinking;
	if (effort !== undefined && !MODEL_POLICY_EFFORTS.includes(effort))
		fail(
			`thinking ${JSON.stringify(request.thinking)} is not an effort level (${MODEL_POLICY_EFFORTS.join("|")}, auto).`,
		);

	const { settings } = session;
	// A launch is approved against the operator settings behind any overlay, as a task spawn is.
	await settings.reloadFromDisk({ includeParents: true });
	const agent: SupervisorLaunchAgent = request.agent ?? {
		name: REMOTE_AGENT,
		model: getBundledAgent(REMOTE_AGENT)?.model,
		source: "bundled",
	};
	const parentModel = session.getActiveModel?.();
	const grants: PerCallModelGrants = {
		settings,
		agentName: agent.name,
		agentModel: agent.model,
		agentSource: agent.source,
		parentModelPattern: parentModel ? parentModelGrantPattern(parentModel) : session.getActiveModelString?.(),
		matchPreferences: structuredClone(getModelMatchPreferences(settings.grantAuthority())),
	};
	const reports: string[] = [];
	const resolve = async (
		selector: string | string[],
		options: { effort?: string; implicitSetting?: string } = {},
	): Promise<PerCallModelChoice> => {
		const resolution = await resolvePerCallModel({
			caller: "remote",
			selector,
			fallback: fallback === "none" ? "none" : undefined,
			effort: options.effort,
			grants,
			modelRegistry: session.modelRegistry,
			implicitSetting: options.implicitSetting,
			// No later launch check on this host repeats it: log findings now.
			log: true,
			fail,
		});
		// Without a loaded catalog the first pattern goes as configured; the destination checks it.
		const choice = resolution.choices[0] ?? {
			pattern: resolution.patterns[0] ?? [selector].flat()[0]!,
			...(options.effort ? { effort: options.effort } : {}),
		};
		if (choice.report) reports.push(choice.report);
		return choice;
	};

	let choice: PerCallModelChoice | undefined;
	// The role a pick came through: its configured chain follows the job, as a task child's does.
	let role: string | undefined;
	let asked = requested;
	if (requested && requested !== "default") {
		// Claude Code cloud names its sessions' models without the provider.
		const selector =
			destination.kind === "claude-code" && /^(claude-code\/)?claude-/.test(requested)
				? `anthropic/${requested.replace(/^claude-code\//, "")}`
				: requested;
		choice = await resolve(selector, { effort });
		role = choice.role;
	} else if (request.defaultModel) {
		asked = undefined;
		// The agent's default: its override, else its frontmatter model, else the parent's.
		const overrides = cfgTaskAgentModelOverrides.get(settings);
		const selection = resolveEffectiveAgentModelSelection({
			settingsOverride: Object.hasOwn(overrides, agent.name) ? overrides[agent.name] : undefined,
			agentModel: grants.agentModel,
			settings,
			modelRegistry: session.modelRegistry,
			activeModelPattern: session.getActiveModelSelector?.() ?? session.getActiveModelString?.(),
			fallbackModelPattern: session.getModelString?.(),
		});
		const setting =
			selection.tier === "agent-override"
				? `task.agentModelOverrides.${agent.name}`
				: selection.tier === "agent-frontmatter"
					? `the ${agent.name} agent's frontmatter model`
					: selection.tier === "role-default"
						? "modelRoles.default"
						: (session.taskDepth ?? 0) > 0
							? "the parent agent's model"
							: undefined;
		role = resolveExplicitModelRole(selection.source, settings) ?? selection.patternSources?.[0]?.role;
		if (selection.patterns.length > 0) {
			// The human's own model, inherited by a top-level spawn, is theirs to run: it is not checked.
			choice =
				setting === undefined && parentModel
					? { pattern: selection.patterns[0]!, model: parentModel }
					: await resolve(selection.patterns, {
							effort,
							implicitSetting: setting ?? "the parent session's model",
						});
		}
	}

	const out: SupervisorLaunchModel = { reports };
	if (fallback && destination.kind === "omp" && fallback !== "none" && fallback !== "chain") {
		// The caller's own list: each entry is a pick like the launch's model, at its own level.
		const entries: string[] = [];
		for (const entry of fallback.split(/[\s,]+/).filter(Boolean)) {
			const { id, effort: level } = wireModel(settings, await resolve(entry));
			entries.push(level ? `${id}:${level}` : id);
		}
		out.fallback = entries.join(",");
	} else if (fallback) {
		out.fallback = fallback;
	}
	if (!choice) {
		// Nothing configured names a default: the destination's own default runs.
		if (effort) out.thinking = effort;
		return out;
	}
	const { id, effort: ran } = wireModel(settings, choice);
	if (destination.kind === "claude-code") {
		const vendor = ANTHROPIC_CLAUDE.exec(id)?.[1];
		if (!vendor) {
			fail(
				`claude-code runs Anthropic's Claude models only; ${asked ? `\`${asked}\` resolves to` : "the default model is"} ${id}. Pick an anthropic/claude-* id or a role whose model is one.`,
			);
		}
		// Claude Code cloud takes no effort setting: the session runs at the model's default.
		out.model = vendor;
		return out;
	}
	out.model = ran ? `${id}:${ran}` : id;
	if (!fallback && session.modelRegistry) {
		const chain = inheritedChain(settings, session.modelRegistry, role, id);
		if (chain.length > 0) out.fallback = chain.join(",");
	}
	return out;
}

/**
 * The configured chain a task child with this pick inherits (its role's, else `default`), as the
 * canonical selectors the destination runs. Under an active policy, a hop it would refuse is left out.
 */
function inheritedChain(
	settings: Settings,
	registry: ModelRegistry,
	role: string | undefined,
	primary: string,
): string[] {
	const policy = loadModelPolicy(settings);
	const enforce = modelPolicyActive(policy) && policy.mode === "enforce";
	const out: string[] = [];
	for (const entry of resolveSubagentInheritedRetryFallbackChain(settings, registry, role) ?? []) {
		const remote = remotePolicySelection(policy, entry, registry);
		let choice: PerCallModelChoice;
		if (remote) {
			if (remote.kind && remote.kind !== "chat") continue;
			choice = { pattern: remote.id, effort: remote.level };
		} else {
			const direct = resolveModelOverride([entry], registry, settings);
			const resolved = direct.model
				? direct
				: (policyRouteResolution(settings, entry, registry, registry.getAvailable("chat")) ?? direct);
			if (!resolved.model) continue;
			const level = resolved.explicitThinkingLevel ? resolved.thinkingLevel : undefined;
			choice = {
				pattern: entry,
				model: resolved.model,
				...(level ? { effort: level } : {}),
			};
		}
		const { id, effort } = wireModel(settings, choice);
		if (id === primary) continue;
		if (enforce && !checkModelSelection(policy, { path: "fallback", model: id, effort }).allowed) continue;
		const selector = effort ? `${id}:${effort}` : id;
		if (!out.includes(selector)) out.push(selector);
	}
	return out;
}

/**
 * Log the Supervisor's caller-policy findings for a launch on a vendor agent: only the Supervisor
 * knows which model that vendor runs, so its verdict is this session's model-policy record.
 */
export function recordSupervisorPolicyFindings(
	settings: Settings,
	machine: string | undefined,
	selector: string | undefined,
	findings: readonly string[],
	action: "reported" | "refused",
): void {
	const { mode } = loadModelPolicy(settings);
	for (const reason of findings) {
		recordModelPolicyViolation(
			{
				path: "supervisor",
				selector: selector ?? "default",
				model: selector ?? "default",
				...(machine ? { setting: `remote machine ${machine}` } : {}),
			},
			reason,
			mode,
			action,
		);
	}
}
