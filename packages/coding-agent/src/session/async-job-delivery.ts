/**
 * Owner-routed async job delivery: formatting and batch-message assembly for
 * `async-result` follow-ups, and the rows a finished `/tan` leaves instead
 * ({@link buildTanResultMessages}).
 *
 * Each {@link AgentSession} registers a delivery sink for its own agent id
 * (`AsyncJobManager.registerDeliverySink`) and enqueues formatted entries on
 * its yield queue; the queue's idle flush injects them as a follow-up turn.
 * This replaces the old single hardwired `onJobComplete` closure that routed
 * every completion — regardless of owner — into the first top-level session.
 */
import { formatDuration, prompt } from "@oh-my-pi/pi-utils";
import { unseenTerminalOutput } from "../async/wait-output";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { AsyncJob } from "../async";
import asyncResultTemplate from "../prompts/tools/async-result.md" with { type: "text" };
import tanResultTemplate from "../prompts/system/tan-result.md" with { type: "text" };
import { type AgentProgress, isTaskToolDetails, type StructuredSubagentOutput } from "../task/task-details";
import { supervisorAgentName } from "../tools/agent-name";
import { parseAgentPeerMetadata, type AgentPeerMetadata } from "../irc/irc-types";
import type { ExternalAgentExecution } from "../registry/agent-hub-types";
import {
	SUPERVISOR_RESULT_MAX_CHARS,
	type SupervisorJobCompletion,
	type SupervisorWorkerReport,
} from "../registry/supervisor-jobs";
import { escapeHarnessTags } from "./harness-tags";
import {
	type CustomMessage,
	type NormalizedCustomMessagePayload,
	TAN_RESULT_MESSAGE_TYPE,
	type TanResultDetails,
} from "./messages";
import type { OutputMeta } from "../tools/output-meta-format";
import { truncateMiddle } from "../tools/streaming-output";
import { supervisorModelFacts, workerReportLine } from "../tools/details/remote";

/**
 * `customType` of the injected async-result follow-up message. The task
 * executor's run monitor matches on it to invalidate a previously recorded
 * yield: a result injected after the yield supersedes that yield's payload.
 */
export const ASYNC_RESULT_MESSAGE_TYPE = "async-result";

/** Result payloads longer than this spill to an artifact with an inline preview. */
export const ASYNC_INLINE_RESULT_MAX_CHARS = 12_000;
export const ASYNC_PREVIEW_MAX_CHARS = 4_000;
/**
 * Tail share of the preview when the link points at a raw capture: tools append
 * notices (wall time, exit code, timeout) after the captured stream.
 */
export const ASYNC_PREVIEW_TAIL_CHARS = 1_000;

export interface AsyncResultEntry {
	jobId: string;
	result: string;
	job: AsyncJob | undefined;
	durationMs: number | undefined;
	/** Identity captured before delivery can be deferred or the worker evicted. */
	peer?: AgentPeerMetadata;
	/**
	 * Owning session's async-delivery generation at enqueue time. A session
	 * transition (`/new`, switch, handoff) bumps the generation, so an entry
	 * whose generation no longer matches belongs to a replaced transcript and
	 * is dropped at flush — even after its job id has been reused, which clears
	 * the manager's per-id suppression marker.
	 */
	epoch: number;
}

/** Persisted completion metadata, shared by delivery and live/replay rendering. */
export interface AsyncResultJobDetails {
	jobId: string;
	type?: AsyncJob["type"];
	label?: string;
	/** What the job was for, in the model's words ({@link AsyncJob.intent}); its receipt's line. */
	intent?: string;
	status?: "completed" | "failed" | "cancelled" | "timed_out" | "unknown";
	durationMs?: number;
	exitCode?: number;
	agentId?: string;
	peer?: AgentPeerMetadata;
	progress?: AgentProgress;
	execution?: ExternalAgentExecution;
	/** Set for a passive (observe-only) job, which never holds the run open; absent for a job that holds it. */
	holdsRun?: false;
	/** Source capture metadata belongs to this job, not to the enclosing delivery report. */
	meta?: OutputMeta;
	/** Full structured payload (source/mode/status/data/error), when the job used an output schema. */
	schema?: StructuredSubagentOutput;
	captureError?: string;
	/** Worker report shown in place of the last tool line. */
	summary?: string;
	/** A remote job's report checked against the worker report contract its spawn opted into. */
	workerResult?: SupervisorWorkerReport;
}

export interface AsyncResultDetails {
	jobs: AsyncResultJobDetails[];
	meta?: OutputMeta;
}

export type SupervisorResultEntry = SupervisorJobCompletion & { text: string };

/** Inline report cap: the whole report delivery fetched, so `remote op:"result"` adds no hidden middle. */
export const SUPERVISOR_REPORT_MAX_CHARS = SUPERVISOR_RESULT_MAX_CHARS;

/**
 * Model-facing body of a Supervisor completion, under the envelope header that already
 * names its status, machine and job id: one run line (exit, model, elapsed), the report
 * text (middle elided only past the byte cap), and a notice only when the report was cut.
 * The raw result object stays in the message details.
 */
export function formatSupervisorCompletion(
	completion: Pick<SupervisorJobCompletion, "link" | "result" | "execution" | "workerReport">,
): string {
	const { result, execution } = completion;
	const run: string[] = [];
	if (typeof result.exit_code === "number" && Number.isInteger(result.exit_code)) run.push(`exit ${result.exit_code}`);
	if (execution.model) run.push(execution.thinking ? `${execution.model}:${execution.thinking}` : execution.model);
	const duration = execution.durationMs;
	if (duration !== undefined && Number.isFinite(duration) && duration > 0) run.push(formatDuration(duration));
	const lines = run.length > 0 ? [`Run: ${run.join(" · ")}`] : [];
	// What was asked for against what ran: a role, an effort or a fallback hop can each differ.
	const modelFacts = supervisorModelFacts(result);
	if (modelFacts.length > 0) lines.push(`Model: ${modelFacts.join(" · ")}`);
	if (typeof result.capture_error === "string" && result.capture_error)
		lines.push(`Capture incomplete: ${result.capture_error}`);
	if (result.termination_reason === "provider_policy")
		lines.push(
			"Ended: provider policy refusal. Final, not transient: report it to the user; do not resend this assignment unless they ask.",
		);
	const report = typeof result.report === "string" ? result.report.trim() : "";
	const shown = truncateMiddle(report, { maxBytes: SUPERVISOR_REPORT_MAX_CHARS }).content;
	if (lines.length > 0 || completion.workerReport) lines.push("");
	if (completion.workerReport) lines.push(workerReportLine(completion.workerReport));
	lines.push(shown || "(no report text)");
	const notices: string[] = [];
	if (result.truncated === true)
		notices.push(
			`[The Supervisor cut this report at ${SUPERVISOR_RESULT_MAX_CHARS.toLocaleString("en-US")} characters.]`,
		);
	if (shown !== report)
		notices.push(
			`[Report shortened here. remote op:"result" to:"${completion.link.jobId}" returns the full report text.]`,
		);
	if (notices.length > 0) lines.push("", ...notices);
	return lines.join("\n");
}

/**
 * Compact, size-capped JSON block for the delivery text, used only for
 * schema-invalid/error results (valid results point to `agent://<jobId>`
 * instead, since the sidecar's `<output>` block already carries the full
 * JSON — no need to duplicate it here).
 */
export function renderStructuredJson(structured: StructuredSubagentOutput): string | undefined {
	if (!Object.hasOwn(structured, "data")) return undefined;
	let serialized: string;
	try {
		serialized = JSON.stringify(structured.data, null, 2) ?? "null";
	} catch {
		return undefined;
	}
	return truncateMiddle(serialized, { maxBytes: ASYNC_PREVIEW_MAX_CHARS }).content;
}

/**
 * Headline for the delivery's "Structured output:" line. `unavailable` means
 * no payload was ever validated (the run failed before yielding, or the
 * schema itself was unusable) — never a schema verdict, so it must not read
 * as "schema unavailable"/"schema invalid".
 */
export function structuredStatusLabel(status: StructuredSubagentOutput["status"]): string {
	return status === "unavailable" ? "unavailable" : `schema ${status}`;
}

/**
 * Which agent handles a result for task job `jobId` names. A task job's id can
 * differ from its agent id (a messaged agent's next turn, vibe turns, workpool
 * batches, /tan) while its output and transcript stay under the agent id.
 * `agent://` answers for this job only when it completed without reporting that
 * it wrote no output; otherwise only `history://` resolves to its turn.
 * `undefined`: the job id already is the agent id, or this is not a task job.
 */
export function taskAgentHandles(
	jobId: string,
	job: Pick<AsyncJob, "type" | "status" | "agentOutputPublished"> | undefined,
	agentUrlId: string | undefined,
): "agent" | "history" | undefined {
	if (job?.type !== "task" || !agentUrlId || agentUrlId === jobId) return undefined;
	return job.status === "completed" && job.agentOutputPublished !== false ? "agent" : "history";
}

/** Longest command a completion header quotes before eliding its middle. */
const COMMAND_IDENTITY_MAX_CHARS = 400;

/**
 * A bash command on one line, middle elided past the cap so commands differing only at the end stay distinct.
 * Names the job in the notices that report on it: its completion and its `notify` matches.
 */
export function commandIdentity(command: string): string {
	const oneLine = command.trim().replace(/\r\n|\r|\n/g, "\\n");
	if (oneLine.length <= COMMAND_IDENTITY_MAX_CHARS) return oneLine;
	const keep = COMMAND_IDENTITY_MAX_CHARS / 2;
	return `${oneLine.slice(0, keep)}…${oneLine.slice(-keep)}`;
}

/**
 * The rows a finished `/tan` job (`request`: the user's work it ran) leaves in
 * its owner's session, which never ran that work: a breadcrumb the user sees,
 * kept out of the model's context, and a hidden record linking the clone's
 * output. Neither asks the owner to act, and the record carries no report
 * body, so the owner neither resumes the tangent nor follows its next steps;
 * the breadcrumb carries the report in full, and `usage` (the clone's spend).
 */
export function buildTanResultMessages(
	jobId: string,
	job: AsyncJob,
	request: string,
	usage?: Pick<TanResultDetails, "cost" | "tokens">,
): {
	breadcrumb: NormalizedCustomMessagePayload<TanResultDetails>;
	record: NormalizedCustomMessagePayload<TanResultDetails>;
} {
	const agentId = job.agentId ?? jobId;
	const failed = job.status === "failed";
	const details: TanResultDetails = {
		jobId,
		agentId,
		work: request,
		failed,
		durationMs: Math.max(0, (job.endTime ?? Date.now()) - job.startTime),
	};
	const record = prompt.render(tanResultTemplate, {
		agentId,
		request: escapeHarnessTags(request),
		failed,
		showAgentUrl: taskAgentHandles(jobId, job, agentId) !== "history",
	});
	return {
		breadcrumb: {
			customType: TAN_RESULT_MESSAGE_TYPE,
			content: request,
			display: true,
			excludeFromContext: true,
			attribution: "agent",
			details: { ...details, report: (failed ? job.errorText : job.resultText) ?? "", ...usage },
		},
		record: { customType: TAN_RESULT_MESSAGE_TYPE, content: record, display: false, attribution: "agent", details },
	};
}

export function buildAsyncResultBatchMessage(
	entries: (AsyncResultEntry | SupervisorResultEntry)[],
	manager?: AsyncJobManagerApi,
): CustomMessage<AsyncResultDetails> | null {
	if (entries.length === 0) return null;
	const jobs = entries.map(entry => {
		const external = "link" in entry;
		const nativeJob = external ? undefined : entry.job;
		const nativeDetails = nativeJob?.latestDetails;
		const nativeProgress =
			nativeJob?.type === "task" && isTaskToolDetails(nativeDetails) && Array.isArray(nativeDetails.progress)
				? nativeDetails.progress.find(
						progress =>
							progress &&
							typeof progress === "object" &&
							progress.id === (nativeJob.agentId ?? nativeJob.id) &&
							Array.isArray(progress.recentTools),
					)
				: undefined;
		const structured = nativeJob?.structured;
		const hasStructuredData = structured ? Object.hasOwn(structured, "data") : false;
		const structuredJson = structured && structured.status !== "valid" ? renderStructuredJson(structured) : undefined;
		const jobId = external ? entry.link.jobId : entry.jobId;
		const status: AsyncResultJobDetails["status"] = external
			? entry.status === "done"
				? "completed"
				: entry.status === "error"
					? "failed"
					: entry.status === "canceled"
						? "cancelled"
						: entry.status === "timed_out"
							? "timed_out"
							: "unknown"
			: nativeJob?.status === "completed" || nativeJob?.status === "failed" || nativeJob?.status === "cancelled"
				? nativeJob.status
				: "unknown";
		const duration = external
			? entry.execution.durationMs
			: nativeJob?.type === "task"
				? nativeProgress?.durationMs
				: entry.durationMs;
		const externalName = external
			? supervisorAgentName({
					requested: entry.link.displayName,
					task: entry.progress.task || entry.link.task,
				})
			: undefined;
		const report = external && typeof entry.result.report === "string" ? entry.result.report.trim() : "";
		const details: AsyncResultJobDetails = {
			jobId,
			type: external ? "task" : nativeJob?.type,
			label: external ? externalName : nativeJob?.label,
			...(external && entry.workerReport ? { workerResult: entry.workerReport } : {}),
			...(nativeJob?.intent ? { intent: nativeJob.intent } : {}),
			...(nativeJob?.holdsRun === false ? { holdsRun: false as const } : {}),
			summary: report || undefined,
			status,
			durationMs: duration !== undefined && Number.isFinite(duration) && duration >= 0 ? duration : undefined,
			exitCode:
				external && typeof entry.result.exit_code === "number" && Number.isInteger(entry.result.exit_code)
					? entry.result.exit_code
					: typeof nativeJob?.latestDetails?.exitCode === "number"
						? nativeJob.latestDetails.exitCode
						: undefined,
			agentId: external
				? entry.progress.id
				: (nativeJob?.agentId ?? (nativeJob?.type === "task" ? jobId : undefined)),
			peer: external
				? parseAgentPeerMetadata({
						name: entry.execution.name ?? entry.link.displayName,
						title: entry.execution.sessionTitle,
						route: "supervisor",
					})
				: (entry.peer ?? parseAgentPeerMetadata(nativeJob?.latestDetails?.peer)),
			progress: external ? entry.progress : nativeProgress,
			execution: external ? { ...entry.execution } : undefined,
			meta: nativeJob?.latestDetails?.meta,
			schema: structured,
			captureError:
				external && typeof entry.result.capture_error === "string" ? entry.result.capture_error : undefined,
		};
		// A disambiguated job id can differ from the agent id its artifacts use.
		const agentUrlId = details.agentId ?? jobId;
		const handles = taskAgentHandles(jobId, nativeJob, agentUrlId);
		// Job output, a subagent's payload and its validation error are text
		// the job controls: they must not close the system-notice envelope or
		// open a forged harness block. Neither may the label naming it.
		// Transcript details retain the raw data.
		// A bash job is named by its whole command: its label truncates the tail, so parallel jobs
		// that share a prefix would otherwise read the same in the notice that delivers them.
		const command = nativeJob?.type === "bash" ? nativeJob.process?.command : undefined;
		const headerLabel = command === undefined ? details.label : commandIdentity(command);
		const tail = nativeJob && unseenTerminalOutput(nativeJob, nativeJob.ownerId ?? "", manager);
		return {
			...details,
			details,
			agentUrlId,
			showAgentUrl: handles === "agent",
			showHistoryUrl: handles === "history",
			result: escapeHarnessTags(external ? entry.text : tail ? `${entry.result}\n${tail}` : entry.result),
			headerLabel: headerLabel ? escapeHarnessTags(headerLabel) : undefined,
			statusLabel: status === "cancelled" ? "canceled" : status === "timed_out" ? "timed out" : status,
			structuredJson: structuredJson === undefined ? undefined : escapeHarnessTags(structuredJson),
			hasStructuredData,
			schemaStatus: structured?.status,
			schemaStatusLabel: structured ? structuredStatusLabel(structured.status) : undefined,
			schemaError: structured?.error === undefined ? undefined : escapeHarnessTags(structured.error),
			schemaValid: structured?.status === "valid",
		};
	});
	const details: AsyncResultDetails = {
		meta: { source: { type: "report", value: "background job delivery" } },
		jobs: jobs.map(job => job.details),
	};
	const text = prompt.render(asyncResultTemplate, {
		multiple: jobs.length > 1,
		jobs,
	});
	const images = entries.flatMap(entry => ("job" in entry ? (entry.job?.latestDetails?.images ?? []) : []));
	return {
		role: "custom",
		customType: ASYNC_RESULT_MESSAGE_TYPE,
		content: images.length > 0 ? [{ type: "text", text }, ...images] : text,
		display: true,
		attribution: "agent",
		details,
		timestamp: Date.now(),
	};
}
