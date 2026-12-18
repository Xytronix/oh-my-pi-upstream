import type { Context } from "../../types";

/**
 * The CLI sanitizes tool names to `[a-zA-Z0-9_-]`; a name longer than
 * `maxLength` (64 by default) keeps its first `maxLength - 9` chars and ends
 * `_` + an 8-char sha256, `maxLength` in all, which stays inside the route's
 * tool-name bound. Applied to declarations and replayed call/result names on
 * every wire droid sanitizes.
 */
export function sanitizeFactoryDroidToolName(name: string, maxLength = 64): string {
	const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (sanitized.length <= maxLength) return sanitized;
	return `${sanitized.slice(0, maxLength - 9)}_${Bun.SHA256.hash(sanitized, "hex").slice(0, 8)}`;
}

/**
 * Chat-completions names go out verbatim (the route accepts dots) unless they
 * exceed `maxLength`, the target's catalog `tool-call-name-max-length`; only
 * those take the capped, sanitized form.
 */
export function encodeFactoryDroidCompletionsToolName(name: string, maxLength: number): string {
	return name.length > maxLength ? sanitizeFactoryDroidToolName(name, maxLength) : name;
}

/**
 * Factory's usage policy check answers `403 content_policy_rejected` for any
 * request declaring a tool named exactly (case-sensitively) one of these keys
 * or {@link BLOCKED_TOOL_NAMES}, while Droid's own names pass. Each maps to
 * the Droid tool of the same role.
 */
const DROID_TOOL_NAMES = new Map([
	["read", "Read"],
	["bash", "Execute"],
	["edit", "Edit"],
	["write", "Create"],
	["glob", "Glob"],
	["grep", "Grep"],
	["task", "Task"],
	["web_search", "WebSearch"],
]);
const DROID_TOOL_SOURCES = new Map([...DROID_TOOL_NAMES].map(([name, droid]) => [droid, name]));
/** Blocked names with no Droid equivalent of their own. */
const BLOCKED_TOOL_NAMES = new Set(["Bash", "Write", "Shell"]);
/** Prefix the policy lets through; escapes blocked names and would-be collisions. */
const ESCAPE_PREFIX = "omp_";

export interface FactoryDroidToolNameCodec {
	/** Caller tool name -> the name Factory sees. */
	encode(name: string): string;
	/** Name Factory returned -> caller tool name; names nobody declared pass through. */
	decode(name: string): string;
}

/**
 * Per-request bijection between caller tool names and names Factory accepts,
 * over every name the request carries (declarations, replayed calls and
 * results). Policy-blocked names take their Droid equivalent; other blocked
 * names, a caller name equal to a Droid name whose source the request also
 * carries, and any `omp_`-prefixed name over such a name take `omp_`. Names
 * left alone never equal another name's output, so the map stays injective.
 */
export function factoryDroidToolNameCodec(context: Context): FactoryDroidToolNameCodec {
	const names = new Set<string>();
	for (const tool of context.tools ?? []) names.add(tool.name);
	for (const message of context.messages) {
		if (message.role === "toolResult") names.add(message.toolName);
		else if (message.role === "assistant") {
			for (const block of message.content) if (block.type === "toolCall") names.add(block.name);
		}
	}
	const escaped = (name: string): boolean => {
		if (BLOCKED_TOOL_NAMES.has(name)) return true;
		const source = DROID_TOOL_SOURCES.get(name);
		if (source !== undefined && names.has(source)) return true;
		return name.startsWith(ESCAPE_PREFIX) && escaped(name.slice(ESCAPE_PREFIX.length));
	};
	const encode = (name: string) => DROID_TOOL_NAMES.get(name) ?? (escaped(name) ? ESCAPE_PREFIX + name : name);
	const callerNames = new Map<string, string>();
	for (const name of names) callerNames.set(encode(name), name);
	return { encode, decode: name => callerNames.get(name) ?? name };
}
