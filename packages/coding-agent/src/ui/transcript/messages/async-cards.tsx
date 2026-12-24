/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Background activity the session reports into the transcript, each a status
 * block hidden with tool activity, plus the IRC coordination cards:
 *
 * - `AsyncResult` (`async-result`): one `✔ Background job completed|failed|cancelled
 *   [type] id (duration)` row per finished job, its artifact-error and minimizer rows
 *   beneath; natively a disclosure per job (`omp.job.receipt`, as a finished
 *   agent leaves) over those notes, task jobs left to their agents' receipts
 *   and task cards. A registered extension renderer owns the card (#14131);
 *   the built-in block stands in while it declines or when it throws.
 * - `LaunchCompletion` (`launch-completion`): one `Supervised process
 *   completed|failed name (exit N) (duration)` row per exited service.
 * - `AsyncNotify` (`async-notify`): one `Background job output` /
 *   `Supervised process output` row per reporting source with its first
 *   matching lines under it (natively the notice's body).
 * - `ProcessWatch` (`process-watch`): one `Looks stalled|failing|up and ready`
 *   row per running job the judge flagged, its command and last output lines
 *   beneath, then the host strain the look saw.
 * - `IrcMessageBlock` (`irc:*` custom messages) and `ParentIrcMessage` (a
 *   consumed parent steer): IRC cards; only the former hides with tool activity.
 *
 * Terminal looks: `omp.status-block` (`src/ui/styles/messages/notice.ts`),
 * `omp.activity` (`panel.ts`), the `omp.custom` frame (`frame.ts`) and the
 * `omp.irc.*` cards (`src/ui/styles/tools/irc.ts`).
 */
import { type JSXNode, nativeRendering, type Reactive, read } from "@oh-my-pi/pi-tui";
import { replaceTabs, truncate } from "@oh-my-pi/pi-tui/text/width";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatCount, formatDuration, sanitizeText } from "@oh-my-pi/pi-utils";
import { type TspSpan, toolIntentLabel } from "@oh-my-pi/pi-wire";
import type { PersistedSnapshot } from "../../../daemon/daemon-types";
import { formatAgentPeer, parseAgentPeerMetadata } from "../../../irc/irc-types";
import type {
	AsyncResultDetails as PersistedAsyncResultDetails,
	AsyncResultJobDetails,
} from "../../../session/async-job-delivery";
import type { AsyncNotifyDetails, ProcessWatchNotice } from "../../../session/transcript/messages";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import { oneLineLabel } from "../../../task/task-details";
import { parseThinkingLevel } from "../../../thinking/levels";
import { formatArtifactErrorNotice } from "../../../tools/output-meta-format";
import { PREVIEW_LIMITS, TRUNCATE_LENGTHS } from "../../../utils/render-utils";
import { FleetReceipt, receiptLine } from "../../fleet/thread";
import type { Receipt } from "../../fleet/types";
import { type IrcMessage, IrcMessageCard } from "../../tools/irc";
import { formatMinimized } from "../../tools/run";
import { notifySourceLabel } from "../../tools/wait";
import { type FramedMessage, type FrameRenderer, MessageFrame, messageText } from "./frame";
import { Notice, StatusBlock, type StatusRow } from "./notices";
import { ToolActivity } from "./panel";
import { structuredReport, structuredSummary } from "./result-card";

/** A native row's trailing facts: each after a dim ` · `, absent ones skipped. */
export function statusFacts(values: readonly (string | undefined)[]): TspSpan[] {
	return values.flatMap(value =>
		value
			? [
					{ t: " · ", s: "dim" },
					{ t: value, s: "dim" },
				]
			: [],
	);
}

/** Status rows hidden with tool activity. */
function ActivityRows(props: { rows: readonly StatusRow[]; visible: Reactive<boolean> }): JSXNode {
	return (
		<ToolActivity visible={props.visible} chatPart="note">
			<StatusBlock rows={props.rows} />
		</ToolActivity>
	);
}

// ─── async-result ─────────────────────────────────────────────────────────────

/** One finished job of an `async-result` message, as delivery persisted it. */
export type AsyncResultJob = Partial<AsyncResultJobDetails>;

/** `details` of an `async-result` message: a batch (`jobs`) or, as older sessions wrote it, one job inline. */
export type AsyncResultDetails = Partial<PersistedAsyncResultDetails> & AsyncResultJob;

/** The jobs of an `async-result` message: its batch, or the one job older sessions wrote inline. */
function asyncResultJobs(details: AsyncResultDetails | undefined): readonly AsyncResultJob[] {
	if (details?.jobs?.length) return details.jobs;
	if (!details) return [{}];
	// The capture failure is the delivery's note ({@link deliveryNote}), not this job's.
	const { jobs: _jobs, meta, ...job } = details;
	return [meta?.minimized ? { ...job, meta: { minimized: meta.minimized } } : job];
}

/**
 * Whether an `async-result` message reports an outcome a transcript fold must leave in view: a job
 * that did not complete (failed, cancelled, timed out or of unknown state), invalid structured
 * output, or lost capture. A job without a status (older sessions) completed.
 */
export function asyncResultNeedsAttention(details: unknown): boolean {
	const result = details as AsyncResultDetails | undefined;
	if (result?.meta?.artifactError) return true;
	return asyncResultJobs(result).some(
		job =>
			(job.status !== undefined && job.status !== "completed") ||
			(job.schema !== undefined && job.schema.status !== "valid") ||
			!!job.captureError ||
			!!job.meta?.artifactError,
	);
}

/** A note row under a finished job (or the whole delivery), `indent` cells in. */
function noteRow(text: string, tone: "warning" | "info", indent: number | undefined): StatusRow {
	return {
		parts: [{ text, color: tone === "warning" ? "warning" : "dim" }],
		indent,
		native: {
			tone,
			message: [tone === "warning" ? { t: text } : { t: text, s: "dim" }],
		},
	};
}

/** The notes under `job`: what its capture lost and what the minimizer cut. */
function jobNotes(job: AsyncResultJob, indent: number | undefined): StatusRow[] {
	const notes: StatusRow[] = [];
	if (job.meta?.artifactError)
		notes.push(noteRow(formatArtifactErrorNotice(job.meta.artifactError), "warning", indent));
	if (job.meta?.minimized) notes.push(noteRow(`Minimized: ${formatMinimized(job.meta.minimized)}`, "info", indent));
	return notes;
}

/** The delivery's own note: its capture failure, if any. */
function deliveryNote(details: AsyncResultDetails | undefined, indent: number | undefined): StatusRow | undefined {
	const error = details?.meta?.artifactError;
	return error ? noteRow(formatArtifactErrorNotice(error), "warning", indent) : undefined;
}

/**
 * Rows of an `async-result` message; `indent` pads them (default 1). Worker
 * completions (an agent id or external execution) head with identity, status,
 * model and timing, then their session title, task, address and report or
 * last tool beneath; plain jobs keep one `Background job <status>` row. A
 * missing status (older sessions) reads as completed; an unfamiliar one renders as `unknown`,
 * never as a success. A native subagent whose
 * receipt is in the transcript (`receipted`: its result card) draws no rows here.
 */
export function asyncResultRows(
	details: AsyncResultDetails | undefined,
	indent?: number,
	receipted?: (agentId: string) => boolean,
	outputs?: readonly (string | undefined)[],
): StatusRow[] {
	const symbols = currentTheme().symbols;
	const head = indent ?? 1;
	const sub = head + 2;
	const rows: StatusRow[] = [];
	const note = (text: string, tone: "warning" | "info"): StatusRow => noteRow(text, tone, indent);
	/** A dim detail line under a job's header; natively it joins that header's notice. */
	const detail = (parts: StatusRow["parts"]): StatusRow => ({
		parts,
		indent: sub,
		native: {
			tone: "info",
			body: true,
			message: parts.flatMap((part, index) =>
				part ? [...(index > 0 ? [{ t: " " }] : []), { t: part.text, s: "dim" as const }] : [],
			),
		},
	});
	for (const [index, job] of asyncResultJobs(details).entries()) {
		if (receipted && job.type === "task" && !job.execution && receipted(job.agentId ?? job.jobId ?? "")) continue;
		const jobId = sanitizeText(job.jobId ?? "unknown");
		const status =
			job.status === undefined
				? "completed"
				: job.status === "completed" ||
					  job.status === "failed" ||
					  job.status === "cancelled" ||
					  job.status === "timed_out"
					? job.status
					: "unknown";
		const statusText = status === "timed_out" ? "timed out" : status;
		const tone =
			status === "completed" ? "success" : status === "failed" || status === "timed_out" ? "error" : "warning";
		const durationMs =
			typeof job.durationMs === "number" && Number.isFinite(job.durationMs) && job.durationMs >= 0
				? job.durationMs
				: undefined;
		const duration = durationMs !== undefined ? formatDuration(durationMs) : undefined;
		const agentId = job.agentId ?? (job.type === "task" ? job.jobId : undefined);
		if (agentId || job.execution) {
			const progress = job.progress;
			const external = Boolean(job.execution);
			const peer =
				parseAgentPeerMetadata(job.peer) ??
				(job.execution
					? { name: job.execution.name, title: job.execution.sessionTitle, route: "supervisor" as const }
					: undefined);
			// The header keeps identity, state and timing; the observed title gets its own capped
			// row so a long title cannot wrap the header across several lines.
			const title = formatAgentPeer(
				agentId ?? job.execution?.jobId ?? jobId,
				peer ? { name: peer.name, route: peer.route } : undefined,
			);
			const sessionTitle =
				peer?.title && peer.title !== peer.name && peer.title !== agentId
					? oneLineLabel(peer.title, TRUNCATE_LENGTHS.TITLE)
					: undefined;
			const model = progress?.resolvedModelIdentity ?? progress?.resolvedModel ?? job.execution?.model;
			const thinking = progress?.resolvedThinkingLevel ?? parseThinkingLevel(job.execution?.thinking);
			const agent = external || !progress?.agent || progress.agent === peer?.name ? undefined : progress.agent;
			const facts = [
				agent,
				model ? sanitizeText(model) : undefined,
				thinking,
				progress?.advisor ? "advisor" : undefined,
				duration,
			];
			rows.push({
				parts: [
					{ text: title, color: tone },
					{ text: statusText, color: tone },
					agent ? { text: agent, color: "muted" } : undefined,
					model ? { text: sanitizeText(model), color: "dim" } : undefined,
					thinking ? { text: thinking, color: "dim" } : undefined,
					progress?.advisor ? { text: "advisor", color: "dim" } : undefined,
					duration ? { text: `(${duration})`, color: "dim" } : undefined,
				],
				indent,
				native: { tone, message: [{ t: `${title} ${statusText}` }, ...statusFacts(facts)] },
			});
			if (sessionTitle) rows.push(detail([{ text: `session ${sessionTitle}`, color: "muted" }]));
			const taskLine = external ? progress?.task || progress?.description : job.label;
			if (
				taskLine &&
				taskLine !== title &&
				taskLine !== agentId &&
				taskLine !== peer?.name &&
				taskLine !== peer?.title
			) {
				rows.push(detail([{ text: oneLineLabel(taskLine), color: "dim" }]));
			}
			const exit = job.exitCode !== undefined ? { text: `exit ${job.exitCode}`, color: "dim" } : undefined;
			rows.push(
				detail(
					external
						? [{ text: [job.execution?.machine, `job ${jobId}`].filter(Boolean).join(" · "), color: "dim" }, exit]
						: [
								{ text: `agent://${sanitizeText(agentId ?? jobId)}`, color: "dim" },
								jobId !== agentId ? { text: `job ${jobId}`, color: "dim" } : undefined,
								exit,
							],
				),
			);
			const summary = job.summary?.trim();
			if (summary) {
				// A structured (JSON) report reads as one summary line, not its first 140 raw characters.
				const structured = structuredReport(summary);
				const lines = structured
					? [structuredSummary(structured)]
					: summary
							.split("\n")
							.map(item => item.trim())
							.filter(Boolean)
							.slice(0, 8);
				for (const line of lines) {
					rows.push(detail([{ text: oneLineLabel(line, 140), color: "dim" }]));
				}
			} else {
				const recentTool = progress?.recentTools[0];
				const recentArgs =
					recentTool?.args && !recentTool.args.trim().startsWith("{") ? recentTool.args : undefined;
				if (recentTool && (!external || recentArgs || !recentTool.args)) {
					rows.push(
						detail([
							{ text: `${symbols.symbol("tree.hook")} ${sanitizeText(recentTool.tool)}`, color: "dim" },
							recentArgs ? { text: sanitizeText(recentArgs), color: "dim" } : undefined,
						]),
					);
				}
			}
		} else {
			const icon = symbols.symbol(
				status === "completed"
					? "status.success"
					: status === "cancelled"
						? "status.aborted"
						: status === "unknown"
							? "status.warning"
							: "status.error",
			);
			const type = job.type ?? "job";
			const label = sanitizeText(job.label || jobId);
			rows.push({
				parts: [
					{ text: `${icon} Background job ${statusText}`, color: tone },
					{ text: `[${type}]`, color: "dim" },
					{ text: label, color: "accent" },
					job.label && job.label !== job.jobId ? { text: jobId, color: "dim" } : undefined,
					duration ? { text: `(${duration})`, color: "dim" } : undefined,
				],
				indent,
				native: {
					tone,
					message: [
						{ t: `Background job ${statusText}` },
						...statusFacts([type, label, job.label ? jobId : undefined, duration]),
					],
				},
			});
			// Search paints expanded terminal rows, not the native heading with the job's intent.
			if (outputs && job.intent) {
				const purpose = sanitizeText(toolIntentLabel(job.intent));
				if (purpose && purpose !== label && purpose !== jobId) rows.push(detail([{ text: purpose, color: "dim" }]));
			}
		}
		const output = outputs?.[index];
		if (output && job.type !== "task") rows.push(detail([{ text: sanitizeText(output), color: "dim" }]));
		if (job.schema) {
			const text = `Structured output: ${job.schema.status}${job.schema.error ? `: ${sanitizeText(job.schema.error)}` : ""}`;
			rows.push(
				job.schema.status === "valid"
					? detail([{ text, color: "dim" }])
					: { ...note(text, "warning"), indent: sub },
			);
		}
		if (job.captureError) rows.push(note(`Capture incomplete: ${sanitizeText(job.captureError)}`, "warning"));
		rows.push(...jobNotes(job, indent));
	}
	const deliveryRow = deliveryNote(details, indent);
	if (deliveryRow) rows.push(deliveryRow);
	return rows;
}

/** Where one job's section of a delivery notice starts: `cut` ends the section before it, `body` starts its output. */
interface JobMark {
	readonly cut: number;
	readonly body: number;
}

const NOTICE_OPEN = "<system-notice>";
const NOTICE_CLOSE = "</system-notice>";
/** The lead line of a one-job notice as sessions before the per-job header wrote it. */
const RESUME_LINE = "Resume your work using the result below.\n";

function lineStart(text: string, at: number): number {
	return text.lastIndexOf("\n", at - 1) + 1;
}

/**
 * Job `id`'s `Job: <id>` line, from `from` on, under its `Background job|Agent <name> — <status>`
 * header (`prompts/tools/async-result.md`; a Supervisor job's line leads with its host).
 */
function jobLineMark(text: string, id: string, from: number): JobMark | undefined {
	const needle = `Job: ${id}\n`;
	for (let at = text.indexOf(needle, from); at >= 0; at = text.indexOf(needle, at + 1)) {
		const line = lineStart(text, at);
		if (line === 0) continue;
		if (at !== line && !(text.startsWith("Supervisor", line) && text.startsWith(" · ", at - 3))) continue;
		const head = lineStart(text, line - 1);
		const header = text.slice(head, line - 1);
		if ((header.startsWith("Background job ") || header.startsWith("Agent ")) && header.includes(" — ")) {
			return { cut: head, body: at + needle.length };
		}
	}
	return undefined;
}

/** Job `id`'s `── Job <id> (label) ──` line, from `from` on, as sessions before the per-job header wrote a batch. */
function rulerMark(text: string, id: string, from: number): JobMark | undefined {
	const needle = `── Job ${id} `;
	for (let at = text.indexOf(needle, from); at >= 0; at = text.indexOf(needle, at + 1)) {
		if (at !== lineStart(text, at)) continue;
		const end = text.indexOf("\n", at);
		if (end < 0) return undefined;
		if (text.slice(at, end).endsWith(" ──")) return { cut: at, body: end + 1 };
	}
	return undefined;
}

/** Where the notice's output ends: its closing tag, else the text's end. */
function noticeEnd(text: string, from: number): number {
	const at = text.lastIndexOf(NOTICE_CLOSE);
	return at >= from ? at : text.length;
}

/** A job's section of a delivery notice as its output: the agent links and structured-output notes after it dropped. */
function sectionOutput(section: string, job: AsyncResultJob): string {
	let out = section;
	if (job.schema) {
		const at = out.lastIndexOf("\n\nStructured output: ");
		if (at >= 0) out = out.slice(0, at);
	}
	if (job.agentId) {
		const at = out.lastIndexOf("\n\nAgent: ");
		if (at >= 0 && /^\n\nAgent: (?:agent|history):\/\//.test(out.slice(at))) out = out.slice(0, at);
	}
	return out.replace(/^\n+/, "").trimEnd();
}

/**
 * Each of `jobs`' output as the delivery notice `text` (an `async-result` message's content) carries
 * it, in order: what a job's receipt discloses. Each job reads only its own section of a batch; a job
 * whose section the notice does not mark is undefined (a lone job then takes the notice's body).
 */
export function asyncResultOutputs(text: string, jobs: readonly AsyncResultJob[]): (string | undefined)[] {
	for (const mark of [jobLineMark, rulerMark]) {
		const marks: JobMark[] = [];
		let from = 0;
		for (const job of jobs) {
			const found = job.jobId === undefined ? undefined : mark(text, job.jobId, from);
			if (!found) break;
			marks.push(found);
			from = found.body;
		}
		if (marks.length === jobs.length) {
			return marks.map((at, i) =>
				sectionOutput(text.slice(at.body, marks[i + 1]?.cut ?? noticeEnd(text, at.body)), jobs[i]!),
			);
		}
	}
	const resume = text.indexOf(RESUME_LINE);
	const open = text.indexOf(NOTICE_OPEN);
	if (jobs.length !== 1 || (resume < 0 && open < 0)) return jobs.map(() => undefined);
	const start = resume >= 0 ? resume + RESUME_LINE.length : open + NOTICE_OPEN.length;
	return [sectionOutput(text.slice(start, noticeEnd(text, start)), jobs[0]!)];
}

/** The heading of a finished job: identity, purpose and outcome. */
function jobReceipt(job: AsyncResultJob): Receipt {
	const name = job.jobId ?? "unknown";
	const line = receiptLine(sanitizeText(job.intent ? toolIntentLabel(job.intent) : (job.label ?? "")));
	return {
		ref: name,
		kind: "job",
		name,
		status:
			job.status === "failed" || job.status === "timed_out"
				? "failed"
				: job.status === "cancelled"
					? "stopped"
					: "done",
		...(job.durationMs !== undefined ? { durationMs: job.durationMs } : {}),
		...(job.exitCode ? { exitCode: job.exitCode } : {}),
		summary: line === name ? "" : line,
	};
}

/** A note as the native block draws it. */
function NoteRow(props: { row: StatusRow }): JSXNode {
	return <Notice tone={props.row.native.tone} message={props.row.native.message} />;
}

/**
 * Finished background jobs, hidden with tool activity: the terminal draws {@link asyncResultRows}
 * (`indent` pads them). Natively each job's heading discloses its own delivery output, with
 * notes under it. A task job, whose task card already
 * settled its agent (and whose agent left a receipt where the tray draws), draws nothing; a delivery
 * with nothing else is hidden. Where the fleet draws receipts, the terminal skips a native
 * subagent's rows as well: its receipt is its one result card.
 */
function AsyncResultBlock(props: {
	details: AsyncResultDetails | undefined;
	text: string;
	indent?: number;
	visible: Reactive<boolean>;
	/** The transcript-wide expansion each receipt's output disclosure follows (each folds on its own). */
	expanded: Reactive<boolean>;
	receipted?: (agentId: string) => boolean;
}): JSXNode {
	const { details, indent } = props;
	const all = asyncResultJobs(details);
	const hasJobs = all.some(job => job.type !== "task");
	const outputs = hasJobs ? asyncResultOutputs(props.text, all) : [];
	const note = deliveryNote(details, indent);
	const empty = !hasJobs && note === undefined;
	const rows = asyncResultRows(details, indent, props.receipted);
	return (
		<ToolActivity
			visible={() => read(props.visible) && !(nativeRendering() ? empty : rows.length === 0)}
			chatPart="note"
		>
			<col
				role="omp.status-block"
				term={() => ({
					rows:
						hasJobs && read(props.expanded) ? asyncResultRows(details, indent, props.receipted, outputs) : rows,
				})}
			>
				{all.map((job, index) => {
					if (job.type === "task") return undefined;
					const output = outputs[index];
					return [
						<FleetReceipt
							details={jobReceipt(job)}
							expanded={props.expanded}
							{...(output !== undefined ? { output } : {})}
						/>,
						...jobNotes(job, indent).map(row => <NoteRow row={row} />),
					];
				})}
				{note && <NoteRow row={note} />}
			</col>
		</ToolActivity>
	);
}

/** An `async-result` message (its `details`: {@link AsyncResultDetails}). */
export interface AsyncResultProps {
	readonly message: FramedMessage & { readonly details?: unknown };
	/** The transcript-wide expansion; the renderer is asked again when it changes. */
	readonly expanded: Reactive<boolean>;
	/** Tool activity shown; hides the built-in rows (not a renderer's output). */
	readonly visible: Reactive<boolean>;
	/** The extension renderer registered for `async-result`: it owns the card. */
	readonly renderer?: FrameRenderer;
	readonly onToggle?: (expanded: boolean) => void;
	/** Whether a native subagent's receipt (its result card) is in the transcript. */
	readonly receipted?: (agentId: string) => boolean;
}

/**
 * Finished background jobs. Without a renderer: the built-in block. With one: an
 * `omp.custom` frame around its output, or around the block while it returns
 * nothing or throws (the frame sets it one cell in, so its rows drop their own pad).
 */
export function AsyncResult(props: AsyncResultProps): JSXNode {
	const details = props.message.details as AsyncResultDetails | undefined;
	const custom = props.renderer;
	const text = messageText(props.message.content);
	if (!custom)
		return (
			<AsyncResultBlock
				details={details}
				text={text}
				visible={props.visible}
				expanded={props.expanded}
				receipted={props.receipted}
			/>
		);
	const fallback = (): JSXNode => (
		<AsyncResultBlock
			details={details}
			text={text}
			indent={0}
			visible={props.visible}
			expanded={props.expanded}
			receipted={props.receipted}
		/>
	);
	const renderer: FrameRenderer = expanded => {
		try {
			return custom(expanded) ?? fallback();
		} catch {
			return fallback();
		}
	};
	return (
		<MessageFrame
			message={props.message}
			role="omp.custom"
			renderer={renderer}
			expanded={props.expanded}
			onToggle={props.onToggle}
		/>
	);
}

// ─── launch-completion ────────────────────────────────────────────────────────

/** `details` of a `launch-completion` message. */
export interface LaunchCompletionDetails {
	readonly daemons?: readonly PersistedSnapshot[];
}

/** Rows of a `launch-completion` message: one per exited service, else the message text. */
export function launchCompletionRows(details: LaunchCompletionDetails | undefined, content: unknown): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	const daemons = details?.daemons ?? [];
	if (daemons.length === 0 && typeof content === "string") {
		rows.push({
			parts: [
				{
					text: `${symbols.symbol("status.success")} ${content}`,
					color: "dim",
				},
			],
			native: { tone: "success", message: [{ t: content }] },
		});
	}
	for (const daemon of daemons) {
		const name = "key" in daemon ? daemon.key : daemon.name;
		const { exitCode, startedAt, exitedAt } = daemon;
		const failed = daemon.state === "failed" || (exitCode !== undefined && exitCode !== 0);
		const label = failed ? "Supervised process failed" : "Supervised process completed";
		const exit = exitCode !== undefined ? `exit ${exitCode}` : undefined;
		const duration =
			exitedAt !== undefined && startedAt !== undefined ? formatDuration(exitedAt - startedAt) : undefined;
		rows.push({
			parts: [
				failed
					? {
							text: `${symbols.symbol("status.error")} ${label}`,
							color: "error",
						}
					: {
							text: `${symbols.symbol("status.success")} ${label}`,
							color: "success",
						},
				{ text: name, color: "accent" },
				exit ? { text: `(${exit})`, color: "dim" } : undefined,
				duration ? { text: `(${duration})`, color: "dim" } : undefined,
			],
			native: {
				tone: failed ? "error" : "success",
				message: [{ t: label }, { t: " " }, { t: name, s: "mono" }, ...statusFacts([exit, duration])],
			},
		});
	}
	return rows;
}

/** Supervised processes that exited (a `launch-completion` message). */
export function LaunchCompletion(props: {
	details?: LaunchCompletionDetails;
	/** The message's content: the row when no service is listed. */
	content: unknown;
	visible: Reactive<boolean>;
}): JSXNode {
	return <ActivityRows rows={launchCompletionRows(props.details, props.content)} visible={props.visible} />;
}

// ─── async-notify ─────────────────────────────────────────────────────────────

/** Rows of an `async-notify` message: a head per source, its first lines beneath (natively the head's body). */
export function asyncNotifyRows(details: AsyncNotifyDetails | undefined): StatusRow[] {
	const info = currentTheme().symbols.symbol("status.info");
	const rows: StatusRow[] = [];
	const detail = (text: string, tone: "info" | "warning"): StatusRow => ({
		parts: [{ text, color: tone === "warning" ? "warning" : "dim" }],
		indent: 3,
		native: {
			tone,
			message: [tone === "info" ? { t: text, s: "mono" } : { t: text }],
		},
	});
	for (const report of details?.reports ?? []) {
		const label = notifySourceLabel(report);
		const total = report.lines.length + report.omitted;
		const tally = formatCount("line", total);
		rows.push({
			parts: [
				{ text: `${info} ${label}`, color: "accent" },
				{ text: report.id, color: "accent" },
				{ text: `(${tally})`, color: "dim" },
			],
			native: {
				tone: "info",
				message: [{ t: label }, ...statusFacts([report.id, tally])],
			},
		});
		const shown = report.lines.slice(0, PREVIEW_LIMITS.OUTPUT_EXPANDED);
		for (const line of shown) {
			const output = replaceTabs(line);
			rows.push({
				// Process output: the terminal cuts an overlong line; natively the notice wraps it in full.
				parts: [{ text: truncate(output, TRUNCATE_LENGTHS.LINE), color: "dim" }],
				indent: 3,
				native: {
					tone: "info",
					body: true,
					message: [{ t: output, s: "mono" }],
				},
			});
		}
		if (total > shown.length) rows.push(detail(`… ${total - shown.length} more`, "info"));
		if (report.stopped) rows.push(detail("Matched too often: notify is off for it", "warning"));
	}
	return rows;
}

/** Output running background jobs or services were asked to report (an `async-notify` message). */
export function AsyncNotify(props: { details?: AsyncNotifyDetails; visible: Reactive<boolean> }): JSXNode {
	return <ActivityRows rows={asyncNotifyRows(props.details)} visible={props.visible} />;
}

// ─── process-watch ────────────────────────────────────────────────────────────

const PROCESS_WATCH_VERDICTS = {
	stalled: { label: "Looks stalled", tone: "warning", symbol: "status.warning" },
	failing: { label: "Looks failing", tone: "error", symbol: "status.error" },
	ready: { label: "Looks up and ready", tone: "info", symbol: "status.info" },
} as const;

/** Rows of a `process-watch` message: a verdict head per flagged job, its command and last output beneath. */
export function processWatchRows(details: ProcessWatchNotice | undefined): StatusRow[] {
	const symbols = currentTheme().symbols;
	const rows: StatusRow[] = [];
	const body = (line: string): StatusRow => {
		const shown = replaceTabs(line);
		return {
			parts: [{ text: truncate(shown, TRUNCATE_LENGTHS.LINE), color: "dim" }],
			indent: 3,
			native: { tone: "info", body: true, message: [{ t: shown, s: "mono" }] },
		};
	};
	for (const job of details?.jobs ?? []) {
		const { label, tone, symbol } = PROCESS_WATCH_VERDICTS[job.verdict];
		const age = `running ${formatDuration(job.ageMs)}`;
		const quiet = job.quietMs === undefined ? undefined : `quiet ${formatDuration(job.quietMs)}`;
		rows.push({
			parts: [
				{ text: `${symbols.symbol(symbol)} ${label}`, color: tone === "info" ? "accent" : tone },
				{ text: job.jobId, color: "accent" },
				{ text: `(${quiet ? `${age}, ${quiet}` : age})`, color: "dim" },
			],
			native: { tone, message: [{ t: label }, ...statusFacts([job.jobId, age, quiet])] },
		});
		rows.push(body(job.command));
		for (const line of job.lastOutput?.split("\n") ?? []) rows.push(body(line));
	}
	if (details?.hostStrain && details.hostStrain.length > 0) {
		const strain = `Host shows ${details.hostStrain.join(", ")}`;
		rows.push({
			parts: [{ text: strain, color: "warning" }],
			indent: 3,
			native: { tone: "warning", message: [{ t: strain }] },
		});
	}
	return rows;
}

/** Running background jobs the process-watch judge flagged (a `process-watch` message). */
export function ProcessWatch(props: { details?: ProcessWatchNotice; visible: Reactive<boolean> }): JSXNode {
	return <ActivityRows rows={processWatchRows(props.details)} visible={props.visible} />;
}

// ─── IRC ──────────────────────────────────────────────────────────────────────

const IRC_KINDS: Readonly<Record<string, IrcMessage["kind"]>> = {
	"irc:incoming": "incoming",
	"irc:autoreply": "autoreply",
	"irc:relay": "relay",
	"irc:workpool": "workpool",
};

/** `details` of an `irc:*` custom message. */
export interface IrcMessageDetails {
	readonly from?: string;
	/** Session title of a sender in another omp instance, shown in place of its pid `from`. */
	readonly fromLabel?: string;
	readonly to?: string;
	/** Peer presentation captured with the message (validated before display). */
	readonly fromPeer?: unknown;
	readonly toPeer?: unknown;
	/** Sender-side queue time (ms); differs from the message timestamp when delivery lagged. */
	readonly sentAt?: unknown;
	/** The body of an `irc:incoming` message. */
	readonly message?: string;
	/** The body of the other kinds. */
	readonly body?: string;
	readonly replyTo?: string;
	readonly pool?: string;
	readonly mode?: string;
}

/** Whether a custom message type is an IRC card. */
export function isIrcMessageType(customType: string): boolean {
	return customType in IRC_KINDS;
}

/** The card of an `irc:*` custom message; undefined for other types. */
export function ircMessage(
	customType: string,
	details: IrcMessageDetails | undefined,
	timestamp: number,
): IrcMessage | undefined {
	const kind = IRC_KINDS[customType];
	if (!kind) return undefined;
	return {
		kind,
		from: details?.fromLabel || details?.from,
		to: details?.to,
		fromPeer: parseAgentPeerMetadata(details?.fromPeer),
		toPeer: parseAgentPeerMetadata(details?.toPeer),
		body: kind === "incoming" ? details?.message : details?.body,
		replyTo: details?.replyTo,
		timestamp,
		sentAt:
			typeof details?.sentAt === "number" && Number.isFinite(details.sentAt) && details.sentAt > 0
				? details.sentAt
				: undefined,
		pool: details?.pool,
		mode: details?.mode,
	};
}

/** An IRC coordination message (`irc:incoming` / `irc:autoreply` / `irc:relay` / `irc:workpool`), hidden with tool activity. */
export function IrcMessageBlock(props: {
	message: {
		readonly customType: string;
		readonly details?: unknown;
		readonly timestamp: number;
	};
	expanded: Reactive<boolean>;
	visible: Reactive<boolean>;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const { customType, details, timestamp } = props.message;
	const card = ircMessage(customType, details as IrcMessageDetails | undefined, timestamp) ?? {
		kind: "relay",
		timestamp,
	};
	return (
		<ToolActivity visible={props.visible} chatPart="note">
			<IrcMessageCard message={card} expanded={() => read(props.expanded)} obfuscator={props.obfuscator} />
		</ToolActivity>
	);
}

/** A parent's steer the session consumed (a user message's `parentIrc`): an incoming IRC card, shown with tool activity off too. */
export function ParentIrcMessage(props: {
	parentIrc: { readonly from: string; readonly body: string };
	timestamp: number;
	expanded: Reactive<boolean>;
	readonly obfuscator?: () => SecretObfuscator | undefined;
}): JSXNode {
	const card: IrcMessage = {
		kind: "incoming",
		from: props.parentIrc.from,
		body: props.parentIrc.body,
		timestamp: props.timestamp,
	};
	return <IrcMessageCard message={card} expanded={() => read(props.expanded)} obfuscator={props.obfuscator} />;
}
