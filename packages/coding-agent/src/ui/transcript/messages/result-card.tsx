/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * A finished agent's result as one card: a native subagent's receipt (`ui/fleet/thread.tsx`) and a
 * Supervisor job's final report (`supervisor-result`, the last message of its subagent view).
 *
 * - The head: the agent's name, its status and facts (model, exit code, host, run time, cost).
 * - A structured (JSON) report shows a one-line summary of its scalar fields and leading prose
 *   field; the pretty-printed JSON sits behind the fold.
 * - A text report shows its first lines as Markdown; the rest sits behind the fold.
 *
 * Terminal look: the `omp.custom` frame (`src/ui/styles/messages/frame.ts`).
 */
import { computed, type JSXNode, type Reactive } from "@oh-my-pi/pi-tui";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatElapsed, sanitizeText } from "@oh-my-pi/pi-utils";
import type { TspTone } from "@oh-my-pi/pi-wire";
import { oneLineLabel } from "../../../task/task-details";
import { cardExpansion } from "../expansion";
import { type FramedMessage, messageText } from "./frame";

export const SUPERVISOR_RESULT_MESSAGE_TYPE = "supervisor-result";

/** `details` of a `supervisor-result` message. */
export interface SupervisorResultDetails {
	readonly status?: string;
	readonly exitCode?: number;
	readonly truncated?: boolean;
	/** The job's display name. */
	readonly name?: string;
	readonly machine?: string;
	readonly durationMs?: number;
}

/** A Markdown heading line (`## Files changed`). */
const HEADING = /^\s{0,3}#{1,6}\s/;
/** A Markdown line's block marker: heading, list bullet or number, quote. */
const BLOCK_MARKER = /^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\d+[.)]\s+)?/;
/** Longest scalar a structured summary quotes inline. */
const FACT_MAX = 48;
/** Scalar and count facts a structured summary lists. */
const FACT_LIMIT = 4;
/** Longest summary line. */
const SUMMARY_MAX = 200;
/** Keys whose string value reads as the report's prose summary. */
const PROSE_KEYS = ["summary", "result", "conclusion", "message", "description", "title"];

const FENCED_JSON = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/;

/** The JSON object or array a report consists of (optionally in one fenced block), else undefined. */
export function structuredReport(text: string): object | undefined {
	const trimmed = text.trim();
	const inner = (FENCED_JSON.exec(trimmed)?.[1] ?? trimmed).trim();
	if (!inner.startsWith("{") && !inner.startsWith("[")) return undefined;
	try {
		const value: unknown = JSON.parse(inner);
		return typeof value === "object" && value !== null ? value : undefined;
	} catch {
		return undefined;
	}
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function firstSentence(text: string): string {
	const line = oneLineLabel(text, SUMMARY_MAX * 2);
	const end = line.search(/[.!?](\s|$)/);
	return end === -1 ? line : line.slice(0, end + 1);
}

/** One line naming a structured report's verdict-like scalars, list sizes and prose summary. */
export function structuredSummary(value: object): string {
	if (Array.isArray(value)) return plural(value.length, "item");
	const record = value as Record<string, unknown>;
	const facts: string[] = [];
	for (const [key, field] of Object.entries(record)) {
		if (facts.length === FACT_LIMIT) break;
		if (PROSE_KEYS.includes(key)) continue;
		if (typeof field === "number" || typeof field === "boolean") facts.push(`${key}: ${field}`);
		else if (typeof field === "string") {
			const line = oneLineLabel(field, FACT_MAX + 1);
			if (line && line.length <= FACT_MAX) facts.push(`${key}: ${line}`);
		} else if (Array.isArray(field)) facts.push(`${key}: ${field.length}`);
	}
	const proseKey = PROSE_KEYS.find(key => typeof record[key] === "string" && (record[key] as string).trim());
	if (proseKey) facts.push(firstSentence(record[proseKey] as string));
	if (facts.length > 0) return oneLineLabel(facts.join(" · "), SUMMARY_MAX);
	const keys = Object.keys(record);
	return oneLineLabel(`${plural(keys.length, "field")}${keys.length ? `: ${keys.join(", ")}` : ""}`, SUMMARY_MAX);
}

/** Plain text as Markdown that reads it literally: emphasis, code and markup characters escaped. */
function literalMarkdown(text: string): string {
	return text.replace(/[\\`*_[\]<>#|~]/g, char => `\\${char}`);
}

/** A text report's lead: its first line that is no heading (else its first line), without block markers. */
function textSummary(lines: readonly string[]): string {
	const bare = lines
		.filter(line => !line.trimStart().startsWith("```"))
		.map(line => ({ heading: HEADING.test(line), text: line.replace(BLOCK_MARKER, "").trim() }))
		.filter(line => line.text);
	return oneLineLabel((bare.find(line => !line.heading) ?? bare[0])?.text ?? "", SUMMARY_MAX);
}

/**
 * A report as the card draws it: one summary line (a structured report's fields, a text report's
 * lead), then the whole report (JSON pretty-printed, text as Markdown) behind the fold. A text
 * report that opens with its lead is its own preview, so no summary repeats it. `report` is the
 * whole report alone: what an opened card shows.
 */
export function reportView(text: string): {
	readonly markdown: string;
	readonly previewLines: number;
	readonly report: string;
} {
	const structured = structuredReport(text);
	if (structured) {
		const summary = literalMarkdown(structuredSummary(structured));
		const report = `\`\`\`json\n${JSON.stringify(structured, null, 2)}\n\`\`\``;
		return { markdown: `${summary}\n\n${report}`, previewLines: 1, report };
	}
	const trimmed = text.trim();
	const lines = trimmed.split("\n");
	const report = trimmed || "_No report._";
	const opensWithLead = !HEADING.test(lines[0]!) && !lines[0]!.trimStart().startsWith("```");
	if (lines.length === 1 || opensWithLead) return { markdown: report, previewLines: 1, report };
	return { markdown: `${literalMarkdown(textSummary(lines))}\n\n${trimmed}`, previewLines: 1, report };
}

/** How a result ended. */
export type ResultStatus = "done" | "failed" | "stopped" | "canceled" | "timed_out" | "unknown";

interface StatusLook {
	readonly label: string;
	readonly tone: TspTone;
	readonly symbol: string;
	readonly border: string;
}

const STATUS_LOOKS: Readonly<Record<ResultStatus, StatusLook>> = {
	done: { label: "done", tone: "success", symbol: "status.success", border: "success" },
	failed: { label: "failed", tone: "error", symbol: "status.error", border: "error" },
	stopped: { label: "stopped", tone: "warning", symbol: "status.aborted", border: "warning" },
	canceled: { label: "canceled", tone: "warning", symbol: "status.aborted", border: "warning" },
	timed_out: { label: "timed out", tone: "error", symbol: "status.error", border: "error" },
	unknown: { label: "unknown", tone: "warning", symbol: "status.warning", border: "warning" },
};

/** What a {@link ResultCard} shows. */
export interface ResultCardProps {
	readonly name: string;
	readonly status: ResultStatus;
	/** Facts after the status, in order (model, host, run time, …). */
	readonly facts: readonly string[];
	/** The report: JSON (structured output) or Markdown text. */
	readonly report: string;
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
}

/** A finished result as a card (see the module docs). */
export function ResultCard(props: ResultCardProps): JSXNode {
	const look = STATUS_LOOKS[props.status];
	const name = oneLineLabel(props.name);
	const { facts } = props;
	const { markdown, previewLines, report } = reportView(props.report);
	const foldable = markdown.split("\n").length > previewLines;
	const { expanded, toggle } = cardExpansion(props.expanded, props.onToggle);
	const collapsed = computed(() => (foldable ? !expanded() : undefined));
	const tag = [`${name} ${look.label}`, ...facts].join(" · ");
	return (
		<card
			role="omp.custom"
			icon="users"
			variant="bare"
			tone={props.status === "done" ? undefined : look.tone}
			head={[
				{ t: name, s: "strong" },
				{ t: ` ${look.label}`, s: look.tone },
			]}
			{...(facts.length > 0 ? { meta: facts.join(" · ") } : {})}
			collapsible={foldable}
			collapsed={collapsed}
			// Tern fades the last preview line: one more keeps the summary legible.
			preview={foldable ? { lines: previewLines + 1 } : undefined}
			term={() => ({
				glyph: currentTheme().symbols.symbol(look.symbol),
				tag,
				border: look.border,
				collapseAfterLines: foldable ? previewLines : undefined,
			})}
			onToggle={toggle}
		>
			{/* Open, the card shows the report alone: its summary line would repeat what follows. */}
			<md text={() => (collapsed() ? markdown : report)} />
		</card>
	);
}

/** The facts after a Supervisor result's status: a non-zero exit code, the host, the run time, truncation. */
export function supervisorResultFacts(details: SupervisorResultDetails): string[] {
	const facts: string[] = [];
	if (typeof details.exitCode === "number" && details.exitCode !== 0) facts.push(`exit ${details.exitCode}`);
	if (details.machine) facts.push(sanitizeText(details.machine));
	if (typeof details.durationMs === "number" && Number.isFinite(details.durationMs) && details.durationMs >= 0)
		facts.push(formatElapsed(details.durationMs));
	if (details.truncated) facts.push("truncated");
	return facts;
}

/** A Supervisor status as a result status. */
function supervisorStatus(status: string | undefined): ResultStatus {
	switch (status) {
		case "done":
		case "canceled":
		case "timed_out":
			return status;
		case "cancelled":
			return "canceled";
		case "error":
			return "failed";
		default:
			return "unknown";
	}
}

/** Whether a `supervisor-result` message's job ended other than cleanly: a transcript fold leaves it in view. */
export function supervisorResultNeedsAttention(details: unknown): boolean {
	const result: SupervisorResultDetails = typeof details === "object" && details !== null ? details : {};
	return supervisorStatus(result.status) !== "done" || (result.exitCode ?? 0) !== 0;
}

/** What a {@link SupervisorResult} shows: a `supervisor-result` message. */
export interface SupervisorResultProps {
	readonly message: FramedMessage & { readonly details?: unknown };
	readonly expanded: Reactive<boolean>;
	readonly onToggle?: (expanded: boolean) => void;
}

/** A `supervisor-result` message. */
export function SupervisorResult(props: SupervisorResultProps): JSXNode {
	const raw = props.message.details;
	const details: SupervisorResultDetails = typeof raw === "object" && raw !== null ? raw : {};
	return (
		<ResultCard
			name={details.name || "Supervisor result"}
			status={details.status === "done" && details.exitCode ? "failed" : supervisorStatus(details.status)}
			facts={supervisorResultFacts(details)}
			report={messageText(props.message.content)}
			expanded={props.expanded}
			{...(props.onToggle ? { onToggle: props.onToggle } : {})}
		/>
	);
}
