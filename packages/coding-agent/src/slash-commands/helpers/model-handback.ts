/**
 * Fork: shared model-target plumbing for `/switch`, `/handback` and
 * `/handoff <model|@role>` — resolving a session model selector and the
 * prompt that picks a task back up after a hand-over.
 */
import type { Model } from "@oh-my-pi/pi-ai";
import type { ConfiguredThinkingLevel } from "../../utils/render-utils";
import { getModelMatchPreferences, resolveCliModel, type ResolveCliModelResult } from "../../config/model-resolver";
import type { Settings } from "../../config/settings";
import { modelMentionSelector } from "../../session/model-mention-syntax";
import type { AgentSession } from "../../session/agent-session";
import type { AgentViewSession } from "../../session/agent-session-handle";

/** Sent when a hand-over lands on a finished turn, so the new model still picks the task up. */
export const HANDBACK_CONTINUE_PROMPT = "Continue the current task from where you left off.";

/** Shown when a hand-back lands while the session is compacting, handing off or mid-retry. */
export const HANDBACK_BUSY_MESSAGE =
	"Session is busy (compacting, handing off or retrying); hand back once it is idle.";

/** Resolve a `/switch`-style selector (fuzzy id, provider/id, @role, :level) against this session. */
export function resolveSessionModelSelector(
	selector: string,
	session: Pick<AgentViewSession, "scopedModels" | "modelRegistry">,
	settings: Settings,
	options: { ignoreScope?: boolean } = {},
): ResolveCliModelResult {
	const scoped = options.ignoreScope ? [] : session.scopedModels.map(entry => entry.model);
	return resolveCliModel({
		cliModel: modelMentionSelector(selector),
		modelRegistry: session.modelRegistry,
		availableModels: scoped.length > 0 ? scoped : undefined,
		settings,
		preferences: getModelMatchPreferences(settings),
	});
}

export interface HandoffTarget {
	model: Model;
	thinkingLevel?: ConfiguredThinkingLevel;
	selector: string;
	warning?: string;
}

/**
 * Split `/handoff` arguments into an optional leading model target and the
 * focus instructions. A resolvable first word uses the same selector grammar
 * as `/switch`; unresolved path-like words remain focus text. An explicit
 * unknown `@role` is an error rather than a silent handoff to the old model.
 */
export function parseHandoffArgs(
	args: string,
	session: AgentSession,
	settings: Settings,
): { target?: HandoffTarget; instructions?: string; error?: string } {
	const trimmed = args.trim();
	const first = trimmed.split(/\s+/, 1)[0] ?? "";
	if (first) {
		const resolved = resolveSessionModelSelector(first, session, settings);
		if (resolved.model) {
			// Slice rather than re-join so multi-line focus text keeps its layout.
			const instructions = trimmed.slice(first.length).trim();
			return {
				target: {
					model: resolved.model,
					thinkingLevel: resolved.thinkingLevel,
					selector: first,
					warning: resolved.warning,
				},
				instructions: instructions || undefined,
			};
		}
		if (first.startsWith("@")) return { error: resolved.error ?? `Unknown model: ${first}` };
	}
	return { instructions: trimmed || undefined };
}

/**
 * Handoff compaction failures raised before any model call (busy, nothing to
 * compact, no model): retrying on another model would fail identically.
 */
export function isLocalHandoffFailure(message: string): boolean {
	return (
		message === "Compaction already in progress" ||
		message === "Already compacted" ||
		message.startsWith("No model selected") ||
		message.startsWith("Nothing to compact")
	);
}
