import type { SlashCommandQueueClass } from "./types";
import { lookupBuiltinSlashCommand } from "./builtin-registry";

/**
 * Commands that only read live state. They answer the operator directly and
 * never mutate the session, so running one under an in-flight turn cannot
 * corrupt it — waiting for the turn boundary would only make the answer stale.
 */
const INSTANT_COMMANDS: Record<string, true> = {
	usage: true,
	cost: true,
	context: true,
	status: true,
	help: true,
	agents: true,
	mcp: true,
	tools: true,
	skills: true,
	extensions: true,
	sessions: true,
	diff: true,
	changelog: true,
	version: true,
};

/**
 * Commands that invalidate transcript state a running turn is reading. These
 * must never be applied mid-turn, and queueing one silently would strand the
 * operator's intent, so callers warn instead.
 */
const DISRUPTIVE_COMMANDS: Record<string, true> = {
	rewind: true,
	compact: true,
	clear: true,
	new: true,
	resume: true,
	fork: true,
	branch: true,
	quit: true,
	exit: true,
};

/** Bare form reports state; with an argument the same name mutates it. */
const INSTANT_WHEN_BARE: Record<string, true> = { model: true, queue: true, todo: true };

/** The command name in `/name args`, lowercased, or undefined when not a command. */
export function parseSlashCommandName(text: string): string | undefined {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/") || trimmed.length < 2) return undefined;
	const spaceIndex = trimmed.indexOf(" ");
	const name = (spaceIndex === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceIndex)).toLowerCase();
	return name.length > 0 ? name : undefined;
}

/**
 * When a slash command submitted mid-turn should run.
 *
 * A command's own `queueClass` wins so a definition can opt out of the name
 * tables. Anything unrecognized — including extension and user commands — is
 * `boundary`: the conservative default, since an unknown handler may mutate
 * session state.
 */
export function classifyQueuedCommand(text: string): SlashCommandQueueClass | undefined {
	const name = parseSlashCommandName(text);
	if (!name) return undefined;
	const declared = lookupBuiltinSlashCommand(name)?.queueClass;
	if (declared) return declared;
	if (Object.hasOwn(DISRUPTIVE_COMMANDS, name)) return "disruptive";
	if (Object.hasOwn(INSTANT_COMMANDS, name)) return "instant";
	if (Object.hasOwn(INSTANT_WHEN_BARE, name) && !text.trim().includes(" ")) return "instant";
	return "boundary";
}
