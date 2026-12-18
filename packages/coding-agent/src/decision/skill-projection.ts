import progressiveSkillsPrompt from "../prompts/system/progressive-skills.md" with { type: "text" };
import { createHash } from "node:crypto";
import type { Skill } from "../extensibility/skills";
import type { SessionManager } from "../session/session-manager";

export type SkillProjectionVariant = "roster" | "progressive";
export interface SkillProjectionOptions {
	variant: SkillProjectionVariant;
	mode: "off" | "shadow" | "suggest" | "automatic";
	/** An active tool reads `skill://`; independent of `skillful`. */
	hasSkillReader: boolean;
	/** `skillful`: list the full roster. Off hides only the roster; progressive discovery stays. */
	listRoster: boolean;
}

export interface SkillPromptProjection {
	variant: SkillProjectionVariant;
	/** Presentation only: the session's loaded skill registry remains unchanged. */
	skills: readonly Skill[];
	/** Deterministic closure to preload, never selected by a decision backend. */
	mandatorySkills: readonly Skill[];
	skillProjectionDigest: string;
	discoveryInstruction?: string;
	diagnostics: readonly string[];
}

/** v2 records how many skills a roster listed; v1 and legacy sessions did not. */
const PROJECTION_VERSION = 2;
const SESSION_ENTRY = "decision-skill-projection";
const DISCOVERY_INSTRUCTION = progressiveSkillsPrompt.trim();

/** Validate the entire loaded dependency graph before allowing suppression. */
export function skillDependencyClosure(
	skills: readonly Skill[],
	names: readonly string[],
): { skills: Skill[]; diagnostics: string[] } {
	const byName = new Map(skills.map(skill => [skill.name, skill]));
	const diagnostics: string[] = [];
	for (const skill of skills) {
		if (skill.alwaysApply !== undefined && typeof skill.alwaysApply !== "boolean") {
			diagnostics.push(`${skill.name}: alwaysApply must be a boolean`);
		}
		for (const field of ["requiresSkills", "categories"] as const) {
			const value = skill[field];
			if (
				value !== undefined &&
				(!Array.isArray(value) || value.some(name => typeof name !== "string" || !name.trim()))
			) {
				diagnostics.push(`${skill.name}: ${field} must be an array of non-empty strings`);
			}
		}
	}
	if (diagnostics.length) return { skills: [], diagnostics };
	const visited = new Set<string>();
	const visiting = new Set<string>();
	const validate = (name: string): void => {
		if (visiting.has(name)) {
			diagnostics.push(`Skill dependency cycle: ${[...visiting, name].join(" -> ")}`);
			return;
		}
		if (visited.has(name)) return;
		const skill = byName.get(name);
		if (!skill) {
			diagnostics.push(`Required skill is not loaded: ${name}`);
			return;
		}
		visiting.add(name);
		for (const dependency of skill.requiresSkills ?? []) validate(dependency);
		visiting.delete(name);
		visited.add(name);
	};
	for (const skill of skills) validate(skill.name);
	for (const name of names) validate(name);
	if (diagnostics.length) return { skills: [], diagnostics };
	const selected = new Set<string>();
	const include = (name: string): void => {
		if (selected.has(name)) return;
		selected.add(name);
		for (const dependency of byName.get(name)!.requiresSkills ?? []) include(dependency);
	};
	for (const name of names) include(name);
	return { skills: [...selected].map(name => byName.get(name)!), diagnostics };
}

/** Pure stable-prefix projection. Invalid A2 configuration fails open to the roster. */
export function buildSkillPromptProjection(
	skills: readonly Skill[],
	options: SkillProjectionOptions,
): SkillPromptProjection {
	const requested = options.variant === "progressive" && (options.mode === "suggest" || options.mode === "automatic");
	// Hidden skills (`hide`, `disable-model-invocation`, `skills.manualSkills`) are never listed as
	// mandatory roots; a listed skill may still require one as a dependency.
	const closure = requested
		? skillDependencyClosure(
				skills,
				skills.filter(skill => skill.alwaysApply === true && skill.hide !== true).map(skill => skill.name),
			)
		: { skills: [], diagnostics: [] };
	if (requested && !options.hasSkillReader) closure.diagnostics.push("Progressive skills require a skill:// reader");
	const variant = requested && closure.diagnostics.length === 0 ? "progressive" : "roster";
	const projected = !options.hasSkillReader
		? []
		: variant === "progressive"
			? closure.skills
			: options.listRoster
				? skills.filter(skill => skill.hide !== true)
				: [];
	const discoveryInstruction = variant === "progressive" ? DISCOVERY_INSTRUCTION : undefined;
	const skillProjectionDigest = createHash("sha256")
		.update(
			JSON.stringify({
				version: PROJECTION_VERSION,
				variant,
				skills: projected.map(skill => [skill.name, skill.description, skill.requiresSkills ?? []]),
				discoveryInstruction,
			}),
		)
		.digest("hex");
	return {
		variant,
		skills: projected,
		mandatorySkills: variant === "progressive" ? closure.skills : [],
		skillProjectionDigest,
		discoveryInstruction,
		diagnostics: closure.diagnostics,
	};
}

type ProjectionSession = Pick<SessionManager, "getSessionId" | "getBranch" | "appendCustomEntry">;
interface SessionProjectionState {
	variants: Map<string, SkillProjectionVariant>;
	cached?: {
		sessionId: string;
		skills: readonly Skill[];
		hasSkillReader: boolean;
		listRoster: boolean;
		projection: SkillPromptProjection;
	};
}

/**
 * The treatment a resumed session keeps. Progressive and a roster that listed skills stay bound;
 * an empty roster (recorded with `listed: 0`), a v1 roster (count unknown) and a legacy session
 * without a record re-derive from current settings, so enabling `skillful` or `progressive` later
 * never replays a catalogue the session's prompt did not carry.
 */
function persistedSkillVariant(data: unknown): SkillProjectionVariant | undefined {
	if (typeof data !== "object" || data === null) return undefined;
	const { version, variant, listed } = data as { version?: unknown; variant?: unknown; listed?: unknown };
	if (variant === "progressive" && (version === 1 || version === PROJECTION_VERSION)) return "progressive";
	if (variant === "roster" && version === PROJECTION_VERSION && typeof listed === "number" && listed > 0)
		return "roster";
	return undefined;
}
const sessionVariants = new WeakMap<ProjectionSession, SessionProjectionState>();

/** Bind once per session, restoring the persisted treatment on switch/resume. */
export function resolveSessionSkillProjection(
	session: ProjectionSession,
	skills: readonly Skill[],
	options: SkillProjectionOptions,
): SkillPromptProjection {
	const sessionId = session.getSessionId();
	let state = sessionVariants.get(session);
	if (!state) {
		state = { variants: new Map() };
		sessionVariants.set(session, state);
	}
	const cached = state.cached;
	if (
		cached?.sessionId === sessionId &&
		cached.skills === skills &&
		cached.hasSkillReader === options.hasSkillReader &&
		cached.listRoster === options.listRoster
	) {
		return cached.projection;
	}
	let variant = state.variants.get(sessionId);
	let projection: SkillPromptProjection;
	if (variant === undefined) {
		const entry = session
			.getBranch()
			.findLast(entry => entry.type === "custom" && entry.customType === SESSION_ENTRY);
		const persistedVariant = entry?.type === "custom" ? persistedSkillVariant(entry.data) : undefined;
		projection = buildSkillPromptProjection(
			skills,
			persistedVariant ? { ...options, variant: persistedVariant, mode: "suggest" } : options,
		);
		variant = persistedVariant ?? projection.variant;
		state.variants.set(sessionId, variant);
		// Off/shadow add no journal traffic. A fallback (no skill reader, invalid skill graph) is not
		// recorded, so a later process re-derives it once the cause is gone.
		const record = {
			version: PROJECTION_VERSION,
			variant,
			...(variant === "roster" ? { listed: projection.skills.length } : {}),
		};
		if (
			!persistedVariant &&
			projection.variant === options.variant &&
			(options.mode === "suggest" || options.mode === "automatic") &&
			// An empty roster re-derives on every resume; record it once.
			!(entry?.type === "custom" && JSON.stringify(entry.data) === JSON.stringify(record))
		) {
			session.appendCustomEntry(SESSION_ENTRY, record);
		}
	} else {
		// Setting changes cannot rewrite an already-bound prefix. Refresh revalidates loaded scope.
		projection = buildSkillPromptProjection(skills, { ...options, variant, mode: "suggest" });
	}
	state.cached = {
		sessionId,
		skills,
		hasSkillReader: options.hasSkillReader,
		listRoster: options.listRoster,
		projection,
	};
	return projection;
}
