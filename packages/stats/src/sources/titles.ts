/**
 * Session titles. Order: (1) a title or name the session records itself;
 * (2) for subagents, the task the parent gave it (task name plus the first
 * meaningful line of the assignment); (3) the first user line after known
 * harness preambles. Titles are bounded to {@link TITLE_MAX} characters.
 *
 * `GENERIC_TITLE_LINES` is the single documented list of fixed harness
 * prefixes that never describe a session.
 */

export const TITLE_MAX = 200;

/**
 * Whole lines (case-insensitive, trimmed, trailing colon optional) that are
 * harness boilerplate rather than a task: the generic subagent preamble and
 * Claude Code's local-command wrappers.
 */
export const GENERIC_TITLE_LINES: readonly string[] = [
	"complete assignment thoroughly",
	"complete the assignment thoroughly",
	"your assignment",
	"assignment",
];

/** Line prefixes of wrapped harness text (Claude Code local-command echoes and caveats). */
export const GENERIC_TITLE_PREFIXES: readonly string[] = [
	"<local-command-caveat>",
	"<command-name>",
	"<command-message>",
];

/** Markdown section headings whose text is structure, not content; the next line names the task. */
const STRUCTURAL_HEADINGS: Record<string, true> = {
	target: true,
	goal: true,
	task: true,
	context: true,
	assignment: true,
	objective: true,
	background: true,
};

function printable(value: string): string {
	let out = "";
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code >= 0x20 && code !== 0x7f) out += char;
	}
	return out;
}

/** Whether a stored or recorded title is harness boilerplate. */
export function isGenericTitle(value: string | null | undefined): boolean {
	const line = value?.trim().toLowerCase();
	if (!line) return true;
	if (GENERIC_TITLE_PREFIXES.some(prefix => line.startsWith(prefix))) return true;
	return GENERIC_TITLE_LINES.includes(line.replace(/:\s*$/u, "").trim());
}

/**
 * First meaningful line of free text: skips blank lines and harness preambles;
 * a structural heading (`# Target`) yields the line after it, any other
 * heading its own text.
 */
export function meaningfulLine(text: string | null | undefined): string | null {
	if (!text) return null;
	for (const raw of text.split(/\r?\n/u)) {
		const line = printable(raw.trim());
		if (!line || isGenericTitle(line)) continue;
		const heading = /^#{1,6}\s+(.*)$/u.exec(line);
		if (heading) {
			const label = heading[1]!.trim();
			if (STRUCTURAL_HEADINGS[label.replace(/:\s*$/u, "").toLowerCase()]) continue;
			if (label) return label.slice(0, TITLE_MAX);
			continue;
		}
		return line.slice(0, TITLE_MAX);
	}
	return null;
}

export interface TitleInput {
	/** Titles/names the session records itself, best first (title entries, display/session names). */
	recorded?: readonly (string | null | undefined)[];
	/** Subagent task name assigned by the parent (task item name / agent id). */
	taskName?: string | null;
	/** Full text of the first user message (the assignment for subagents). */
	firstUserText?: string | null;
}

/** Session title by the documented precedence; `null` when nothing meaningful is known. */
export function deriveSessionTitle({ recorded = [], taskName, firstUserText }: TitleInput): string | null {
	for (const value of recorded) {
		if (value && !isGenericTitle(value)) return printable(value.trim()).slice(0, TITLE_MAX);
	}
	const line = meaningfulLine(firstUserText);
	const task = taskName?.trim();
	if (task) return (line ? `${task}: ${line}` : task).slice(0, TITLE_MAX);
	return line;
}

/**
 * Task name of a subagent transcript: its file stem (the task item name / agent
 * id the parent assigned), when the file is not a timestamped root transcript.
 */
export function subagentTaskName(sessionFile: string | null | undefined): string | null {
	if (!sessionFile?.endsWith(".jsonl")) return null;
	const stem = sessionFile
		.split(/[\\/]/u)
		.pop()
		?.replace(/\.jsonl$/u, "");
	if (!stem || /^\d{4}-\d{2}-\d{2}T/u.test(stem) || /^[0-9a-f-]{32,}$/iu.test(stem)) return null;
	return stem.slice(0, 120);
}

/** Text of a user message: the string itself or its first non-empty text block. */
export function userMessageText(content: unknown): string | null {
	if (typeof content === "string") return content.trim() ? content : null;
	if (!Array.isArray(content)) return null;
	for (const block of content) {
		if (block && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			if (typeof block.text === "string" && block.text.trim()) return block.text;
		}
	}
	return null;
}
