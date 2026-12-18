/**
 * Readable names for Supervisor jobs.
 *
 * The registry id stays the `sub_` address. This name is display-only: an
 * explicit identifier wins, then a short backend title, otherwise two
 * CamelCase tokens taken from the task. The same text always yields the same
 * name.
 */

const STOP_WORDS = new Set([
	"a",
	"an",
	"the",
	"and",
	"or",
	"then",
	"with",
	"for",
	"to",
	"of",
	"in",
	"on",
	"at",
	"by",
	"from",
	"into",
	"via",
	"using",
	"use",
	"used",
	"run",
	"running",
	"do",
	"does",
	"please",
	"just",
	"that",
	"this",
	"it",
	"its",
	"be",
	"is",
	"are",
	"was",
	"were",
	"after",
	"before",
	"while",
	"when",
	"if",
	"so",
	"as",
	"your",
	"you",
	"my",
	"our",
	"their",
	"also",
	"than",
	"next",
	"first",
	"second",
	"once",
	"not",
	"no",
	"yes",
	"per",
	"each",
	"both",
	"all",
	"any",
	"me",
	"will",
	"can",
	"should",
	"must",
	"reply",
	"write",
	"output",
	"return",
	"respond",
	"answer",
	"two",
	"line",
	"lines",
	"bash",
	"shell",
	"command",
	"commands",
	"tool",
	"tools",
	"file",
	"files",
	"path",
	"about",
	"over",
	"under",
	"again",
	"still",
	"only",
	"very",
	"more",
	"most",
	"some",
	"such",
	"these",
	"those",
	"there",
	"here",
	"what",
	"which",
	"who",
	"how",
	"where",
	"why",
	"make",
	"made",
	"let",
	"lets",
	"now",
	"off",
	"out",
	"up",
	"down",
	"tmp",
	"temp",
	"home",
	"usr",
	"var",
	"bin",
	"src",
	"node",
	"modules",
	"packages",
	"cwd",
]);

const HASH_ADJECTIVES = ["Amber", "Brisk", "Calm", "Dusk", "Eager", "Fair", "Gentle", "Hazy", "Ivory", "Keen"];
const HASH_NOUNS = ["Cedar", "Delta", "Ember", "Falcon", "Harbor", "Iris", "Juniper", "Lark", "Maple", "Nimbus"];

/** Keys a tool-argument preview prefers, matching native task rows. */
const TOOL_ARG_KEYS = ["command", "file_path", "path", "pattern", "query", "url", "task", "prompt"] as const;

export interface SupervisorNameInput {
	/** Caller-requested name. An identifier is kept; a phrase is derived. */
	requested?: string;
	/** Backend title. Used only when it is already a short identifier. */
	title?: string;
	/** Task text. The derivation source when no identifier was given. */
	task?: string;
}

/** Collapse control characters and cap a single display line. */
function compactLine(text: string, max: number): string {
	const oneLine = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
	const cap = Math.max(1, max);
	const chars = [...oneLine];
	return chars.length > cap ? `${chars.slice(0, cap - 1).join("")}…` : oneLine;
}

/** A `sub_` job id is an address, never a display name or a derivation source. */
function isJobAddress(value: string | undefined): boolean {
	return Boolean(value && /^sub_/i.test(value.trim()));
}

/** Accept `TmuxHaiku` and reject sentences, paths, and `sub_` ids. */
function identifierName(value: string | undefined): string | undefined {
	if (!value || isJobAddress(value)) return undefined;
	const trimmed = value.trim();
	if (!/^[A-Za-z][A-Za-z0-9]{0,31}$/.test(trimmed)) return undefined;
	return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function pathCrumbs(text: string): Set<string> {
	const crumbs = new Set<string>();
	for (const chunk of text.split(/\s+/)) {
		if (!chunk.includes("/")) continue;
		for (const part of chunk.split(/[^A-Za-z0-9]+/)) {
			if (part) crumbs.add(part.toLowerCase());
		}
	}
	return crumbs;
}

function significantTokens(text: string): string[] {
	const crumbs = pathCrumbs(text);
	const tokens: string[] = [];
	for (const token of text.split(/[^A-Za-z0-9]+/)) {
		if (!token || /^\d+$/.test(token)) continue;
		const lower = token.toLowerCase();
		if (STOP_WORDS.has(lower) || crumbs.has(lower)) continue;
		tokens.push(token);
	}
	const preferred = tokens.filter(token => token.length >= 3);
	return (preferred.length > 0 ? preferred : tokens).slice(0, 2);
}

function camelToken(token: string): string {
	const clean = [...token].slice(0, 16).join("");
	if (clean.length <= 4 && clean === clean.toUpperCase() && /[A-Za-z]/.test(clean)) return clean;
	const lower = clean.toLowerCase();
	return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function deriveAgentName(text: string): string {
	const name = significantTokens(text).map(camelToken).join("");
	return [...name].slice(0, 32).join("");
}

function hashedName(text: string): string {
	let hash = 2166136261;
	for (const char of text) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 16777619);
	}
	const value = hash >>> 0;
	return `${HASH_ADJECTIVES[value % HASH_ADJECTIVES.length]}${HASH_NOUNS[(value >>> 8) % HASH_NOUNS.length]}`;
}

/**
 * Resolve the display name for one Supervisor job.
 * An explicit identifier (`SleepHaiku`) wins. A phrase passed as `requested`
 * is derived on its own. A sentence-shaped backend title does not override
 * the task, including when it is a truncated copy of that task.
 */
export function supervisorAgentName(input: SupervisorNameInput): string {
	const explicit = identifierName(input.requested) ?? identifierName(input.title);
	if (explicit) return explicit;
	const requested = isJobAddress(input.requested) ? "" : (input.requested?.trim() ?? "");
	const task = input.task?.trim() ?? "";
	const title = isJobAddress(input.title) ? "" : (input.title?.trim() ?? "");
	const requestedIsTask =
		!requested ||
		requested === task ||
		(task.length > 0 && (task.startsWith(requested.replace(/…$/, "")) || requested.startsWith(task.slice(0, 40))));
	const source = (!requestedIsTask ? requested : "") || task || title;
	return deriveAgentName(source) || hashedName(source || "agent");
}

/** One short argument preview. Empty when the payload has no display key. */
export function summarizeToolArgs(args: unknown, max = 60): string {
	if (typeof args === "string") return compactLine(args, max);
	if (!args || typeof args !== "object" || Array.isArray(args)) return "";
	const record = args as Record<string, unknown>;
	for (const key of TOOL_ARG_KEYS) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return compactLine(value, max);
	}
	return "";
}

/**
 * Show a stored tool-argument string. JSON objects become the same preview
 * native rows use; a payload with no preview key contributes nothing.
 */
export function displayToolArgs(value: string | undefined): string {
	if (!value) return "";
	const trimmed = value.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
		try {
			return summarizeToolArgs(JSON.parse(trimmed) as unknown);
		} catch {
			return "";
		}
	}
	return trimmed;
}
