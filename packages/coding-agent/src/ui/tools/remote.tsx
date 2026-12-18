/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The Supervisor `remote` tool. Spawn draws like a native task card: one agent
 * row (status, name, task) with its machine, job, session, requested model,
 * fallback and run time. Other ops get a `Remote <op> <job>` head over one
 * compact block, never a JSON key dump; the same summary is the model-facing
 * result text ({@link remoteSummaryLines}). The Supervisor payload rides in
 * `details.payload`.
 */
import type { TspAgentProps, TspTone } from "@oh-my-pi/pi-wire";
import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import type { ExternalAgentExecution } from "../../registry/agent-hub-types";
import { oneLineLabel, supervisorAgentName } from "../../task/task-details";
import { field, type RemoteRenderArgs, type RemoteRenderDetails, remoteSummaryLines } from "../../tools/details/remote";
import { ErrorText, NoteText } from "./agent-common";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Render context the `remote` card receives from its live tool instance. */
export interface RemoteRenderContext {
	/** Current execution of a job this session tracks, once the worker has reported it. */
	resolveSupervisorExecution?: (jobId: string) => ExternalAgentExecution | undefined;
}

/** The transcript's render context for a `remote` call: the tool's live Supervisor execution lookup. */
export function remoteRenderContext(toolName: string, tool: unknown): RemoteRenderContext | undefined {
	if (toolName !== "remote" || !isRecord(tool) || typeof tool.resolveSupervisorExecution !== "function")
		return undefined;
	return {
		resolveSupervisorExecution: tool.resolveSupervisorExecution as RemoteRenderContext["resolveSupervisorExecution"],
	};
}

/** Terminal outcomes of an externally hosted worker. */
type RemoteAgentStatus = "pending" | "running" | "completed" | "failed" | "cancelled" | "timed_out";

function payloadOf(result: ToolResult<RemoteRenderDetails> | undefined): Record<string, unknown> | undefined {
	if (result?.details?.payload) return result.details.payload;
	const text = result?.content?.find(block => block.type === "text" && block.text)?.text;
	if (!text) return undefined;
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function plainText(result: ToolResult<RemoteRenderDetails> | undefined): string {
	return result ? resultText(result).trim() : "";
}

function agentStatus(status: string | undefined, failed: boolean): RemoteAgentStatus {
	if (failed) return "failed";
	switch (status) {
		case "running":
			return "running";
		case "done":
		case "completed":
			return "completed";
		case "error":
		case "failed":
			return "failed";
		case "canceled":
		case "cancelled":
			return "cancelled";
		case "timed_out":
			return "timed_out";
		default:
			// No observed execution status: never claim the worker is running.
			return "pending";
	}
}

/** The agent row's glyph status and, for outcomes it has no glyph for, a toned badge. */
function rowStatus(status: RemoteAgentStatus): {
	readonly status: TspAgentProps["status"];
	readonly badge?: { readonly text: string; readonly tone: TspTone };
} {
	switch (status) {
		case "completed":
			return { status: "done" };
		case "failed":
			return { status: "failed", badge: { text: "failed", tone: "error" } };
		case "cancelled":
			return { status: "aborted", badge: { text: "cancelled", tone: "error" } };
		case "timed_out":
			return { status: "failed", badge: { text: "timed out", tone: "error" } };
		default:
			return { status };
	}
}

/** Actual execution timing from backend boundaries; a settled run never grows. */
function executionTiming(execution: ExternalAgentExecution | undefined, now = Date.now()): string | undefined {
	const startedAt = execution?.startedAt;
	if (startedAt === undefined || !Number.isFinite(startedAt)) return undefined;
	const endedAt = execution?.endedAt;
	if (endedAt !== undefined && Number.isFinite(endedAt) && endedAt >= startedAt) {
		return `ran ${formatDuration(endedAt - startedAt)}`;
	}
	return execution?.status === "running" ? `elapsed ${formatDuration(Math.max(0, now - startedAt))}` : undefined;
}

/** A spawn card's content. */
interface SpawnView {
	name: string;
	jobId: string | undefined;
	description: string | undefined;
	status: RemoteAgentStatus;
	model: string | undefined;
	thinking: string | undefined;
	facts: string[];
	error: string | undefined;
}

/**
 * Spawn receipt merged with the last observed execution: the worker resolves
 * `@default` after the receipt, so `observed` wins once it is known.
 */
function spawnView(
	args: RemoteRenderArgs | undefined,
	result: ToolResult<RemoteRenderDetails> | undefined,
	payload: Record<string, unknown> | undefined,
	observed: ExternalAgentExecution | undefined,
): SpawnView {
	const details = result?.details;
	const message = args?.message ?? "";
	const name =
		details?.name ||
		supervisorAgentName({
			requested: args?.name,
			title: field(payload, "title"),
			task: message,
		}) ||
		"Agent";
	const jobId = details?.jobId || field(payload, "job_id") || field(payload, "id");
	// Only a backend-resolved model is observed; the caller's selector is a request.
	const receiptModel = details?.model || field(payload, "model_resolved") || field(payload, "model");
	// An `@alias` request says nothing about the eventual model, so only concrete selectors are labelled.
	const requestedModel = [field(payload, "model_requested"), args?.model].find(
		selector => selector && !selector.startsWith("@"),
	);
	// A selector such as `@default` is a request, not the model that runs.
	const model = observed?.model || (receiptModel?.startsWith("@") ? undefined : receiptModel);
	const machine = observed?.machine || details?.machine || field(payload, "machine") || args?.machine;
	// Once the worker reports an execution, its title is authoritative, including a cleared one.
	const sessionTitle = observed ? observed.sessionTitle : field(payload, "session_title");
	return {
		name,
		jobId,
		description: message && message !== name ? oneLineLabel(message) : undefined,
		status: agentStatus(observed?.status || field(payload, "status") || details?.status, result?.isError === true),
		model,
		thinking: observed?.thinking || details?.thinking || field(payload, "thinking") || args?.thinking,
		facts: [
			machine ? oneLineLabel(machine, 80) : undefined,
			jobId ? `job ${oneLineLabel(jobId, 80)}` : undefined,
			sessionTitle && sessionTitle !== name ? `session ${oneLineLabel(sessionTitle, 80)}` : undefined,
			!model && requestedModel ? `requested ${oneLineLabel(requestedModel, 60)}` : undefined,
			observed?.fallback
				? `fallback${observed.fallbackFrom ? ` from ${oneLineLabel(observed.fallbackFrom, 80)}` : ""}`
				: undefined,
			executionTiming(observed),
		].filter((fact): fact is string => fact !== undefined),
		error: result?.isError ? oneLineLabel(plainText(result) || "Supervisor spawn failed") : undefined,
	};
}

/** Last observed execution per job, so a card stays resolved once its job leaves the live roster. */
const lastObserved = new Map<string, ExternalAgentExecution>();

function spawnCard(
	args: RemoteRenderArgs | undefined,
	result: ToolResult<RemoteRenderDetails> | undefined,
	context: RemoteRenderContext | undefined,
): ToolView {
	const payload = payloadOf(result);
	const jobId = spawnView(args, result, payload, undefined).jobId;
	let observed: ExternalAgentExecution | undefined;
	if (jobId) {
		const live = context?.resolveSupervisorExecution?.(jobId);
		if (live) lastObserved.set(jobId, live);
		observed = live ?? lastObserved.get(jobId);
	}
	const view = spawnView(args, result, payload, observed);
	const row = rowStatus(view.status);
	const model = [view.model, view.thinking].filter(Boolean).join(" ");
	const badges = [
		...(row.badge ? [row.badge] : []),
		...(model ? [{ text: oneLineLabel(model, 60), tone: "muted" as const }] : []),
	];
	return {
		head: { title: "Remote", target: view.name, targetKind: "text" },
		tone: result?.isError ? "error" : undefined,
		// The framed spawn card sits off the transcript like a task card; other ops stay flush.
		term: { margin: true },
		body: [
			<agent
				key={view.jobId ?? view.name}
				name={view.name}
				task={view.description}
				status={row.status}
				thinking={view.thinking}
				model={view.model}
				badges={badges.length > 0 ? badges : undefined}
			/>,
			view.facts.length > 0 ? <NoteText message={view.facts.join(" · ")} token="dim" /> : undefined,
			view.error ? <ErrorText message={view.error} /> : undefined,
		],
	};
}

/** Card body lines of a non-spawn op: the error, or the compact summary. */
function compactLines(
	op: string,
	args: RemoteRenderArgs | undefined,
	result: ToolResult<RemoteRenderDetails>,
): string[] {
	if (result.isError) return [oneLineLabel(plainText(result) || `remote ${op} failed`)];
	return remoteSummaryLines(op, args, result.details, payloadOf(result), plainText(result));
}

function remoteView(
	args: RemoteRenderArgs | undefined,
	result: ToolResult<RemoteRenderDetails> | undefined,
	context: RemoteRenderContext | undefined,
): ToolView {
	const op = args?.op || result?.details?.op || "remote";
	if (op === "spawn") return spawnCard(args, result, context);
	// `status sub_x`: the op and the job, schedule or session it addresses.
	const target = [op, result?.details?.jobId || args?.to || args?.scheduleId || args?.sessionId]
		.filter(Boolean)
		.join(" ");
	if (!result) return { head: { title: "Remote", target, targetKind: "text" } };
	const lines = compactLines(op, args, result);
	return {
		head: { title: "Remote", target, targetKind: "text" },
		tone: result.isError ? "error" : undefined,
		body: result.isError ? (
			<ErrorText message={lines.join("\n")} />
		) : (
			lines.map(line => <NoteText message={line} token="toolOutput" />)
		),
	};
}

export const remotePresenter: ToolPresenter<RemoteRenderArgs, RemoteRenderDetails> = {
	merge: true,
	call(args, state) {
		return remoteView(args, undefined, state.renderContext as RemoteRenderContext | undefined);
	},
	result(result, state, args) {
		return remoteView(args, result, state.renderContext as RemoteRenderContext | undefined);
	},
};

registerToolPresenter("remote", remotePresenter);
