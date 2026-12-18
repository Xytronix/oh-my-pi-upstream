import type { AgentEvent } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type {
	ExternalAgentControls,
	ExternalAgentExecution,
	ExternalAgentViewEvent,
	WorkerViewCapabilities,
} from "./agent-hub-types";
import { oneLineLabel, supervisorAgentName, type AgentProgress } from "../task/task-details";
import { errorMessage, isRecord, logger } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import type { RpcPromptSource } from "../modes/rpc/rpc-types";
import { isBlobPackRef } from "../session/blob-store";
import { packedCheckpoint, type PackedLinesRef } from "../session/session-persistence";
import type { SessionManager } from "../session/session-manager";
import {
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
	type SubagentLifecyclePayload,
	type SubagentProgressPayload,
} from "../task/types";
import { emitSubagentFrame, type EventBus } from "../utils/event-bus";
import {
	type AgentRef,
	type AgentRegistryApi,
	callSupervisorPrompt,
	callSupervisorTool,
	SUPERVISOR_CAPTURE_LOG_GONE_RE,
} from "./agent-registry";
import {
	activeSupervisorRetry,
	effectiveSupervisorThinking,
	initialSupervisorProgress,
	projectSupervisorEvent,
	isTranscriptMessage,
	SupervisorMessageAssembler,
	SupervisorViewState,
	supervisorEventPage,
	supervisorPayload,
	supervisorSessionEvent,
	supervisorStatus,
	type SupervisorEventPage,
	type SupervisorSessionEvent,
	type SupervisorStatus,
} from "./supervisor-events";
import { cfgSupervisorMcpUrl } from "../config/fork-settings";
import type { ModelRegistry } from "../config/model-registry";
import { supervisorCallerToken } from "./supervisor-caller";
import { supervisorCallerModelPolicy } from "./supervisor-caller-policy";
import {
	validateWorkerResult,
	type WorkerResult,
	type WorkerResultMode,
	workerResultInstructions,
} from "../worker-result";

export const SUPERVISOR_JOB_ENTRY = "supervisor-job";
const POLL_INTERVAL_MS = 1000;
const CALL_TIMEOUT_MS = 15_000;
/** Capture ack retries widen; they never share the one-second observation poll. */
const CAPTURE_ACK_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000];
/** Failed observation calls retry from the poll interval, doubling up to these caps. */
const RETRY_CAP_RUNNING_MS = 30_000;
const RETRY_CAP_FINISHED_MS = 5 * 60_000;
/** A finished job's capture is lost once this many observations in a row found the log gone. */
const CAPTURE_LOST_FAILURES = 3;
/** Streamed transcript lines merge into one journal checkpoint for this long... */
const CHECKPOINT_COALESCE_MS = 3_000;
/** ...or until they reach this many bytes, whichever comes first. */
const CHECKPOINT_COALESCE_BYTES = 64 * 1024;
/** Largest report the Supervisor returns from `result`; delivery and inspection both ask for it. */
export const SUPERVISOR_RESULT_MAX_CHARS = 8_000;
/** Discovery cadence for jobs another process linked to this root, while adoption is armed. */
const ADOPT_POLL_MS = 10_000;
/** Adoption stays armed this long after a launch signal or the last sighting of a running adopted job. */
const ADOPT_ARM_MS = 60 * 60_000;
/** The first scan pages back to this root's creation; later scans only cover the last few minutes. */
const ADOPT_FIRST_PAGE_LIMIT = 200;
const ADOPT_PAGE_LIMIT = 25;
/** Start times are wall clocks from another host; page this far past the previous horizon. */
const ADOPT_HORIZON_SLACK_MS = 5 * 60_000;

export interface SupervisorJobOwner {
	parentSessionId: string;
	parentAgentId: string;
	parentToolCallId: string;
}

export interface SupervisorJobLink extends SupervisorJobOwner {
	jobId: string;
	rootSessionId: string;
	endpointId: string;
	task: string;
	index: number;
	createdAt: number;
	displayName?: string;
	/** A resumed execution retains its predecessor without replacing its result. */
	resumedFrom?: string;
	/**
	 * Spawn-time wave name: the result waits until every job of this parent agent spawned under the
	 * same name has settled, then the whole wave delivers together in spawn order, as one follow-up.
	 */
	wave?: string;
	/**
	 * Dispatched by another process with this root's linkage (a Supervisor workload): observed and
	 * journaled for the roster, never delivered as a result here and never capture-acknowledged,
	 * since the dispatching process consumes the result and may still read the job's event log.
	 */
	adopted?: true;
	/**
	 * This session is a secondary parent of the job (listed in its durable `secondary_parents`
	 * on the Supervisor): the result fans out here through normal delivery and the session
	 * shares control (steer/cancel/extend) by proving membership in the job's parent set.
	 * Capture ack stays exclusive to the owning parent whose identity `parent_*` records —
	 * a linked session never releases the owner's remote capture.
	 */
	linked?: true;
	/**
	 * The job's recorded root on the Supervisor. Equal to {@link rootSessionId} unless this session
	 * is a `linked` secondary parent, where it is the owning parent's root — identity assertions
	 * compare poll payloads against it, while {@link rootSessionId} keeps this session's scope.
	 */
	jobRootSessionId?: string;
	/**
	 * Worker report contract the owning spawn opted into. Its final report is checked against it
	 * before delivery or an explicit `result`; absent, the report is plain text. Never set on an
	 * adopted or linked job, whose contract this session did not choose.
	 */
	workerResult?: WorkerResultMode;
}

export interface SupervisorJobCompletion {
	link: SupervisorJobLink;
	result: Record<string, unknown>;
	progress: AgentProgress;
	execution: ExternalAgentExecution;
	status: SupervisorStatus;
	isPending: () => boolean;
	/** The checked worker report, for a job whose spawn opted into {@link SupervisorJobLink.workerResult}. */
	workerReport?: SupervisorWorkerReport;
}

/**
 * A terminal job's final report checked against its worker report contract. `valid` holds the
 * worker's own account, separate from the job's run status: it grants nothing and starts no retry.
 * `invalid` is a report that is not exactly one conforming JSON object; `unavailable` is a job
 * whose run did not complete (or whose report was cut), so its text was not read as a report.
 */
export type SupervisorWorkerReport =
	| { mode: WorkerResultMode; state: "valid"; value: WorkerResult }
	| { mode: WorkerResultMode; state: "invalid"; error: string }
	| { mode: WorkerResultMode; state: "unavailable"; reason: string };

/** How the report must travel: the validator's shape alone does not say it is the whole final message. */
const WORKER_RESULT_TRANSPORT =
	"Your final message is this report and nothing else: exactly one standalone JSON object, with no text before or after it, no Markdown code fence and no wrapper. Put any explanation inside summary and evidence, in any language.";

/** The prompt an opted-in job receives: the task, then its report contract. Deterministic, so a keyed replay matches. */
export function workerResultPrompt(task: string, mode: WorkerResultMode): string {
	return `${task}\n\n${workerResultInstructions(mode)}\n\n${WORKER_RESULT_TRANSPORT}`;
}

/** `promise`, rejected early with the reason once `signal` aborts; the shared check keeps running. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	signal.throwIfAborted();
	const { promise: raced, resolve, reject } = Promise.withResolvers<T>();
	const onAbort = () => reject(signal.reason);
	signal.addEventListener("abort", onAbort, { once: true });
	promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
	return raced;
}

function isWorkerResultMode(value: unknown): value is WorkerResultMode {
	return value === "status" || value === "lean4";
}

/** An owned Supervisor job that has finished, as {@link SupervisorJobs.ended} lists it. */
export interface SupervisorEndedJob {
	jobId: string;
	status: Exclude<SupervisorStatus, "running">;
	displayName?: string;
	task: string;
	/** The destination session the job ran in, once the Supervisor reported it. */
	sessionId?: string;
	parentAgentId: string;
	resumedFrom?: string;
	createdAt: number;
	/** When the backend says it ended (epoch ms); undefined when it never reported one. */
	endedAt?: number;
	/** The Supervisor's `termination_reason` (e.g. `provider_policy`), when it reported one. */
	terminationReason?: string;
}

interface SupervisorJobsHost {
	sessionManager: Pick<
		SessionManager,
		"getSessionId" | "getEntries" | "appendCustomEntry" | "ensureOnDisk" | "flush" | "putPackedSync" | "getPackedSync"
	>;
	settings: Settings;
	registry: AgentRegistryApi;
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
	fetch?: FetchImpl;
	/** Resolves exact `enabledModels` entries in a launch's `caller_model_policy`. */
	modelRegistry?: Pick<ModelRegistry, "getAvailable">;
	isDisposed?: () => boolean;
	getDeliveryEpoch?: () => number;
	onComplete?: (completion: SupervisorJobCompletion) => Promise<void>;
}

type SupervisorProgressState = Pick<
	AgentProgress,
	| "toolCount"
	| "requests"
	| "tokens"
	| "cost"
	| "durationMs"
	| "contextTokens"
	| "currentTool"
	| "currentToolArgs"
	| "currentToolStartMs"
	| "lastIntent"
	| "recentTools"
	| "recentOutput"
>;

interface SupervisorCheckpoint {
	/**
	 * 2: transcript lines are journaled as {@link linesRef} and `lines` stays empty, so a reader
	 * that predates the format keeps the cursor chain, status and progress. Absent: lines inline.
	 */
	format?: 2;
	fromCursor: number;
	cursor: number;
	/** Earliest unfinished turn frame, for rebuilding partial state after a restart. */
	viewFromCursor?: number;
	reset: boolean;
	transcriptBase: number;
	lines: string[];
	linesRef?: PackedLinesRef;
	eventsComplete: boolean;
	status: SupervisorStatus;
	execution: ExternalAgentExecution;
	progress: SupervisorProgressState;
	captureError?: string;
	/** The Supervisor no longer has the capture log; no later observation re-reads its events. */
	captureLost?: boolean;
}

/** A job transcript in order: lines in memory, and journaled segments not read yet. */
type SupervisorTranscriptPart = string | PackedLinesRef;

/**
 * Observed-but-unjournaled progress. `checkpoint.fromCursor` is the last journaled cursor, so
 * the merged record chains onto the durable journal. A crash loses at most this window; restore
 * re-reads those events from the older cursor, and replay is idempotent.
 */
interface PendingCheckpoint {
	checkpoint: SupervisorCheckpoint;
	since: number;
	bytes: number;
	/** New transcript lines or intent. A cursor-only advance never forces a write on its own. */
	dirty: boolean;
}

interface JournalRecord {
	version: 1;
	rootSessionId: string;
	endpointId: string;
	jobId: string;
	/**
	 * `delivered`: the result was handed to the spawning subagent, whose own session holds the message.
	 * `undelivered`: that subagent rejected the handoff; the result still needs delivery.
	 */
	action:
		| "spawn"
		| "checkpoint"
		| "state"
		| "result"
		| "consumed"
		| "capture_acknowledged"
		| "delivered"
		| "undelivered";
	link?: SupervisorJobLink;
	payload?: Record<string, unknown>;
	checkpoint?: SupervisorCheckpoint;
	terminalEvents?: AgentEvent[];
}

interface ObservedJob {
	link: SupervisorJobLink;
	ref?: AgentRef;
	execution: ExternalAgentExecution;
	status: SupervisorStatus;
	/** The Supervisor's `termination_reason` once the job ended. */
	terminationReason?: string;
	steerable: boolean;
	progress: AgentProgress;
	cursor: number;
	viewFromCursor?: number;
	replayAfter?: number;
	transcript: SupervisorTranscriptPart[];
	/**
	 * `view.messages` holds every transcript message and `transcript` only lines. Restore leaves
	 * it false: journaled segments are read and parsed only once a view or transcript read asks.
	 */
	hydrated: boolean;
	/** A final report whose text the view drops from the last assistant message once hydrated. */
	pendingReport?: string;
	transcriptBytes: number;
	/** A reset advances the base beyond every cursor from the prior transcript generation. */
	transcriptBase: number;
	transcriptCache?: Buffer;
	terminalEvents?: AgentEvent[];
	receipt?: Record<string, unknown>;
	eventsComplete: boolean;
	captureErrors: Set<string>;
	result?: Record<string, unknown>;
	/** See {@link SupervisorCheckpoint.captureLost}. */
	captureLost: boolean;
	/** Consecutive failed observation calls; widens the retry delay. */
	failures: number;
	/** Consecutive observations that found the capture log gone; any other outcome resets it. */
	logGoneFailures: number;
	/** JSON of the last `state` payload in the journal, so an identical status is not journaled again. */
	journaledState?: string;
	/** User-result delivery status, independent of capture acknowledgement. */
	consumed: boolean;
	accepted: boolean;
	acknowledgementAppended: boolean;
	/** Remote capture may be dropped; checkpoint and result already live in this session. */
	captureAcknowledged: boolean;
	/** Restored terminal capture still needs one events read before ack, unless already marked. */
	refetchEvents: boolean;
	ackAttempt: number;
	acking: boolean;
	ackTimer?: NodeJS.Timeout;
	view: SupervisorViewState;
	assembler: SupervisorMessageAssembler;
	listeners: Set<(update: ExternalAgentViewEvent) => void>;
	delivering: boolean;
	refreshing: boolean;
	terminalPublished: boolean;
	timer?: NodeJS.Timeout;
	tail: Promise<void>;
	pendingCheckpoint?: PendingCheckpoint;
	/** The worker report check of one terminal report, shared so each report is checked once. */
	workerCheck?: { report: string; verdict: Promise<SupervisorWorkerReport> };
}

interface SupervisorResumeOrigin {
	job: ObservedJob;
	scope: string;
	signal: AbortSignal;
}

function endpointIdentity(url: string): string {
	return new Bun.CryptoHasher("sha256").update(url).digest("hex");
}

function validLink(value: unknown): value is SupervisorJobLink {
	if (!isRecord(value)) return false;
	return (
		["jobId", "rootSessionId", "endpointId", "parentSessionId", "parentAgentId", "parentToolCallId", "task"].every(
			key => typeof value[key] === "string" && value[key].length > 0,
		) &&
		(value.displayName === undefined || typeof value.displayName === "string") &&
		(value.resumedFrom === undefined ||
			(typeof value.resumedFrom === "string" && value.resumedFrom.startsWith("sub_"))) &&
		(value.adopted === undefined || value.adopted === true) &&
		(value.linked === undefined || value.linked === true) &&
		(value.wave === undefined || typeof value.wave === "string") &&
		(value.jobRootSessionId === undefined || typeof value.jobRootSessionId === "string") &&
		(value.workerResult === undefined || isWorkerResultMode(value.workerResult)) &&
		typeof value.index === "number" &&
		Number.isSafeInteger(value.index) &&
		value.index >= 0 &&
		typeof value.createdAt === "number" &&
		Number.isFinite(value.createdAt) &&
		String(value.jobId).startsWith("sub_")
	);
}

function validLinesRef(value: unknown): value is PackedLinesRef {
	return (
		isRecord(value) &&
		isBlobPackRef(value.ref) &&
		["count", "bytes"].every(
			key => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] > 0,
		)
	);
}

/** The journaled part of a job's progress, detached from the live arrays it keeps mutating. */
function progressState(progress: AgentProgress): SupervisorProgressState {
	return {
		toolCount: progress.toolCount,
		requests: progress.requests,
		tokens: progress.tokens,
		cost: progress.cost,
		durationMs: progress.durationMs,
		contextTokens: progress.contextTokens,
		currentTool: progress.currentTool,
		currentToolArgs: progress.currentToolArgs,
		currentToolStartMs: progress.currentToolStartMs,
		lastIntent: progress.lastIntent,
		recentTools: [...progress.recentTools],
		recentOutput: [...progress.recentOutput],
	};
}

function pushTranscriptMessage(view: SupervisorViewState, entry: unknown): void {
	if (isRecord(entry) && entry.type === "message" && isTranscriptMessage(entry.message))
		view.messages.push(entry.message);
}

/** Newline-terminated lines of a journaled segment, as the checkpoint that packed them held them. */
function splitTranscriptLines(text: string): string[] {
	const lines: string[] = [];
	let start = 0;
	for (let end = text.indexOf("\n"); end !== -1; end = text.indexOf("\n", start)) {
		lines.push(text.slice(start, end + 1));
		start = end + 1;
	}
	return lines;
}

function parseCheckpoint(value: unknown): SupervisorCheckpoint | undefined {
	if (!isRecord(value) || !isRecord(value.execution) || !isRecord(value.progress)) return undefined;
	const { execution, progress } = value;
	if (
		!["fromCursor", "cursor", "transcriptBase"].every(
			key => typeof value[key] === "number" && Number.isSafeInteger(value[key]) && value[key] >= 0,
		) ||
		(value.cursor as number) < (value.fromCursor as number) ||
		typeof value.reset !== "boolean" ||
		(value.viewFromCursor !== undefined &&
			(typeof value.viewFromCursor !== "number" ||
				!Number.isSafeInteger(value.viewFromCursor) ||
				value.viewFromCursor < 0 ||
				value.viewFromCursor > (value.cursor as number))) ||
		typeof value.eventsComplete !== "boolean" ||
		!supervisorStatus(value.status) ||
		(value.eventsComplete && value.status === "running") ||
		(value.captureError !== undefined && typeof value.captureError !== "string") ||
		!Array.isArray(value.lines) ||
		!value.lines.every(line => typeof line === "string" && line.endsWith("\n")) ||
		(value.format !== undefined && value.format !== 2) ||
		(value.linesRef !== undefined &&
			(value.format !== 2 || value.lines.length > 0 || !validLinesRef(value.linesRef))) ||
		(value.captureLost !== undefined && typeof value.captureLost !== "boolean") ||
		execution.backend !== "supervisor" ||
		typeof execution.jobId !== "string" ||
		(execution.durationMs !== undefined &&
			(typeof execution.durationMs !== "number" ||
				!Number.isFinite(execution.durationMs) ||
				execution.durationMs < 0)) ||
		!["machine", "sessionId", "sessionTitle", "model", "thinking", "agentBackend", "fallbackFrom", "name"].every(
			key => execution[key] === undefined || typeof execution[key] === "string",
		) ||
		(execution.fallback !== undefined && typeof execution.fallback !== "boolean") ||
		!["startedAt", "endedAt"].every(
			key =>
				execution[key] === undefined ||
				(typeof execution[key] === "number" && Number.isFinite(execution[key]) && execution[key] > 0),
		) ||
		!["toolCount", "requests", "tokens", "cost", "durationMs"].every(
			key => typeof progress[key] === "number" && Number.isFinite(progress[key]) && progress[key] >= 0,
		) ||
		!["contextTokens", "currentToolStartMs"].every(
			key =>
				progress[key] === undefined ||
				(typeof progress[key] === "number" && Number.isFinite(progress[key]) && progress[key] >= 0),
		) ||
		!["currentTool", "currentToolArgs", "lastIntent"].every(
			key => progress[key] === undefined || typeof progress[key] === "string",
		) ||
		!Array.isArray(progress.recentOutput) ||
		!progress.recentOutput.every(line => typeof line === "string") ||
		!Array.isArray(progress.recentTools) ||
		!progress.recentTools.every(
			tool =>
				isRecord(tool) &&
				typeof tool.tool === "string" &&
				typeof tool.args === "string" &&
				typeof tool.endMs === "number" &&
				Number.isFinite(tool.endMs),
		)
	)
		return undefined;
	return value as unknown as SupervisorCheckpoint;
}

function presentString(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Creation time (epoch ms) of a UUIDv7 session id; 0 when the id carries no timestamp. */
function uuidv7Time(id: string): number {
	const hex = id.replaceAll("-", "");
	if (!/^[0-9a-f]{12}7[0-9a-f]{19}$/i.test(hex)) return 0;
	return Number.parseInt(hex.slice(0, 12), 16);
}

function parseExecutionTime(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
	}
	if (typeof value !== "string" || !value.trim()) return undefined;
	const numeric = Number(value);
	if (Number.isFinite(numeric) && numeric > 0) return parseExecutionTime(numeric);
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function updateLiveRetry(progress: AgentProgress, payload: Record<string, unknown>): void {
	const retry = activeSupervisorRetry(payload);
	if (retry && payload.deadline) retry.deadlineMs = parseExecutionTime(payload.deadline);
	progress.retryState = retry;
	const count = payload.quota_recoveries;
	progress.quotaRecoveries = count === 1 || count === 2 ? count : undefined;
}

/** Extends the unjournaled window; the result still chains from the last journaled cursor. */
function mergePendingCheckpoint(
	pending: PendingCheckpoint | undefined,
	next: SupervisorCheckpoint,
	dirty: boolean,
	now: number,
): PendingCheckpoint {
	let bytes = 0;
	for (const line of next.lines) bytes += Buffer.byteLength(line);
	if (!pending) return { checkpoint: next, since: now, bytes, dirty };
	const base = pending.checkpoint;
	return {
		checkpoint: {
			...next,
			fromCursor: base.fromCursor,
			reset: base.reset,
			transcriptBase: base.transcriptBase,
			lines: base.lines.concat(next.lines),
			captureError: next.captureError ?? base.captureError,
		},
		since: pending.dirty ? pending.since : now,
		bytes: pending.bytes + bytes,
		dirty: pending.dirty || dirty,
	};
}

function checkpointDue(pending: PendingCheckpoint, now: number): boolean {
	return (
		pending.dirty && (now - pending.since >= CHECKPOINT_COALESCE_MS || pending.bytes >= CHECKPOINT_COALESCE_BYTES)
	);
}

/** A root-session-owned observer of Supervisor execution; it never owns the remote process. */
export class SupervisorJobs {
	readonly #host: SupervisorJobsHost;
	readonly #jobs = new Map<string, ObservedJob>();
	readonly #starts = new Map<string, Promise<Record<string, unknown>>>();
	readonly #accepted = new Set<string>();
	readonly #pendingAcknowledgements = new Set<string>();
	readonly #launchFailures = new Map<string, Error>();
	#scope = "";
	#url = "";
	#endpointId = "";
	#rootSessionId = "";
	#deliveryEpoch = 0;
	#controller = new AbortController();
	#disposed = false;
	#adoptUntil = 0;
	#adoptTimer?: NodeJS.Timeout;
	/** Newest job start time already scanned; the next scan stops just past it. */
	#adoptHorizon = 0;
	/** Linked jobs whose Supervisor record lacks a full parent identity; never re-queried. */
	readonly #adoptRejected = new Set<string>();
	/** Linked jobs whose adoption failed transiently; retried on the next scan. */
	readonly #adoptRetry = new Set<string>();

	constructor(host: SupervisorJobsHost) {
		this.#host = host;
	}

	get rootSessionId(): string {
		return this.#host.sessionManager.getSessionId();
	}

	#configuredUrl(): string {
		return cfgSupervisorMcpUrl.get(this.#host.settings)?.trim() ?? "";
	}

	#currentScope(): string {
		return `${this.rootSessionId}:${endpointIdentity(this.#configuredUrl())}:${this.#host.getDeliveryEpoch?.() ?? 0}`;
	}

	#active(job?: ObservedJob): boolean {
		return (
			!this.#disposed &&
			!this.#host.isDisposed?.() &&
			this.#rootSessionId === this.rootSessionId &&
			this.#deliveryEpoch === (this.#host.getDeliveryEpoch?.() ?? 0) &&
			this.#url === (cfgSupervisorMcpUrl.get(this.#host.settings)?.trim() ?? "") &&
			(!job ||
				(this.#jobs.get(job.link.jobId) === job &&
					(!job.ref || this.#host.registry.get(job.link.jobId) === job.ref)))
		);
	}

	/** Local journal recovery only: never starts a new remote job or waits for the network. */
	async restore(): Promise<void> {
		if (this.#disposed || this.#host.isDisposed?.()) return;
		const scope = this.#currentScope();
		if (scope === this.#scope) return;
		// A scope switch replays the journal and scans the Supervisor roster once; a
		// re-entrant restore must observe the generation it replaced, not a stale one.
		this.#detach();
		this.#scope = scope;
		this.#rootSessionId = this.rootSessionId;
		this.#url = cfgSupervisorMcpUrl.get(this.#host.settings)?.trim() ?? "";
		this.#endpointId = endpointIdentity(this.#url);
		this.#deliveryEpoch = this.#host.getDeliveryEpoch?.() ?? 0;
		if (!this.#url) return;
		const consumed = new Set<string>();
		// The latest handoff record per job wins: a revoked handoff is not delivery evidence.
		const handedOff = new Set<string>();
		/** Malformed entries per job; one aggregate warn after the replay loop. */
		const malformed = new Map<string, number>();
		const storedResults = new Map<ObservedJob, { payload: Record<string, unknown>; terminalEvents: unknown }>();
		for (const entry of this.#host.sessionManager.getEntries()) {
			// Delivery and its journal acknowledgement can be separated by a crash.
			if (
				entry.type === "custom_message" &&
				isRecord(entry.details) &&
				Array.isArray(entry.details.supervisorJobs)
			) {
				for (const identity of entry.details.supervisorJobs) {
					if (
						isRecord(identity) &&
						typeof identity.rootSessionId === "string" &&
						identity.endpointId === this.#endpointId &&
						typeof identity.jobId === "string"
					)
						consumed.add(identity.jobId);
				}
			}
			if (entry.type !== "custom" || entry.customType !== SUPERVISOR_JOB_ENTRY || !isRecord(entry.data)) continue;
			const data = entry.data;
			// A record under another root was carried into this file by a branch or fork (rewind
			// included): the conversation that spawned the job continues here, so the job does too.
			if (
				data.version !== 1 ||
				typeof data.rootSessionId !== "string" ||
				data.endpointId !== this.#endpointId ||
				typeof data.jobId !== "string"
			)
				continue;
			try {
				if (
					data.action === "spawn" &&
					validLink(data.link) &&
					data.link.jobId === data.jobId &&
					data.link.endpointId === this.#endpointId
				) {
					if (!this.#jobs.has(data.jobId)) this.#jobs.set(data.jobId, this.#newJob(this.#inherit(data.link)));
				}
				const job = this.#jobs.get(data.jobId);
				if (!job) continue;
				if (data.action === "delivered") {
					handedOff.add(data.jobId);
				} else if (data.action === "undelivered") {
					handedOff.delete(data.jobId);
				} else if (data.action === "consumed") {
					if (!this.#pendingAcknowledgements.has(`${this.#rootSessionId}:${this.#endpointId}:${data.jobId}`))
						job.consumed = true;
					else job.acknowledgementAppended = true;
				} else if (data.action === "capture_acknowledged") {
					job.captureAcknowledged = true;
				} else if (data.action === "checkpoint") {
					const checkpoint = parseCheckpoint(data.checkpoint);
					if (checkpoint) this.#applyCheckpoint(job, checkpoint);
				} else if (isRecord(data.payload)) {
					// A checkpoint chain broken by corrupt entries leaves eventsComplete
					// unset. Hold the durable result record; the post-pass applies it once
					// it knows the capture was acknowledged (the ack record follows the
					// result in the journal).
					if (
						data.action === "result" &&
						!job.eventsComplete &&
						!job.result &&
						typeof data.payload.status === "string" &&
						data.payload.status !== "running"
					) {
						storedResults.set(job, { payload: data.payload, terminalEvents: data.terminalEvents });
					}
					if (data.action === "state") job.journaledState = JSON.stringify(data.payload);
					this.#apply(job, data.action, data.payload, data.terminalEvents);
				}
			} catch (error) {
				malformed.set(data.jobId, (malformed.get(data.jobId) ?? 0) + 1);
				logger.debug("Skipping malformed Supervisor journal entry", { jobId: data.jobId, error: String(error) });
			}
		}
		// An unrevoked handoff is the same evidence as the injected root message: never redeliver.
		for (const jobId of handedOff) consumed.add(jobId);
		// One warn per job: a corrupt checkpoint poisons the chain, so every later
		// record fails on it — per-entry warns flood startup logs (hundreds seen).
		for (const [jobId, count] of malformed)
			logger.warn(`Skipped ${count} malformed Supervisor journal ${count === 1 ? "entry" : "entries"}`, { jobId });
		for (const job of this.#jobs.values()) {
			// Journals written before a direct dispatch by this conversation counted as owned recorded
			// it observe-only, which swallowed its result. Still pending, it is owned.
			if (
				job.link.adopted &&
				!job.result &&
				job.link.parentSessionId === (job.link.jobRootSessionId ?? job.link.rootSessionId)
			) {
				const { adopted: _, ...owned } = job.link;
				job.link = owned;
			}
		}
		for (const [job, deferred] of storedResults) {
			if (job.result || !job.captureAcknowledged) continue;
			// A broken checkpoint chain never sets eventsComplete, so #apply skipped
			// this job's result record in the loop. The durable ack proves the remote
			// capture was released, so the stored result is terminal truth: mark
			// eventsComplete and re-apply rather than re-poll a dead event stream.
			job.eventsComplete = true;
			job.viewFromCursor = undefined;
			this.#apply(job, "result", deferred.payload, deferred.terminalEvents);
			if (typeof deferred.payload.capture_error !== "string" || !deferred.payload.capture_error) {
				const captureError = "journal checkpoint chain broken; remote capture already acknowledged";
				this.#appendTranscript(job, this.#captureNote(job, captureError));
				job.captureErrors.add(captureError);
			}
		}

		for (const job of this.#jobs.values()) {
			if (!this.#pendingAcknowledgements.has(`${this.#rootSessionId}:${this.#endpointId}:${job.link.jobId}`))
				job.consumed ||= consumed.has(job.link.jobId);
			job.accepted ||= consumed.has(job.link.jobId) || this.#accepted.has(`${this.#scope}:${job.link.jobId}`);
			job.execution.connection = "disconnected";
			// A marked capture replays from the parent checkpoint. Anything else re-reads events, except a
			// finished adopted job: its capture stays with the dispatching process and the checkpoint holds it,
			// and a lost capture, which has no events left to read.
			if (job.captureAcknowledged || job.captureLost || (job.link.adopted && job.result)) job.refetchEvents = false;
			else if (!job.result) job.replayAfter = job.viewFromCursor;
			else job.refetchEvents = true;
			this.#register(job);
			this.#publish(job, true);
			this.#schedule(job, 0);
		}
		if (this.#adoptionArmed()) this.#scheduleAdoption();
		// Jobs launched outside the `remote` tool (a direct Supervisor `run` carrying
		// this root's linkage) leave no local spawn record, so journal replay alone
		// misses them. One discovery scan per attach; the first page reaches back to
		// this root's creation, and a still-running adopted job keeps discovery armed.
		// An armed timer already scans, so only an unarmed observer fires it directly.
		if (this.#url && !this.#adoptTimer)
			void this.#adoptLinked()
				.catch(error => logger.debug("Supervisor linked-job discovery failed", { error: String(error) }))
				.finally(() => {
					if (this.#adoptionArmed()) this.#scheduleAdoption();
				});
	}

	/**
	 * A link journaled under an ancestor session's root, rebased onto this root. The Supervisor
	 * still records the ancestor, so identity checks and capture ack use {@link SupervisorJobLink.jobRootSessionId}.
	 */
	#inherit(link: SupervisorJobLink): SupervisorJobLink {
		if (link.rootSessionId === this.#rootSessionId) return link;
		return {
			...link,
			rootSessionId: this.#rootSessionId,
			jobRootSessionId: link.jobRootSessionId ?? link.rootSessionId,
		};
	}

	/** Seed a newly attached or reset observer without replaying raw events or completion delivery. */
	replay(): void {
		if (!this.#active()) return;
		for (const job of this.#jobs.values()) {
			this.#publish(job, true);
			const snapshot = job.view.snapshot();
			for (const listener of job.listeners) {
				try {
					listener(snapshot);
				} catch (error) {
					logger.warn("Supervisor view listener failed", { error: String(error) });
				}
			}
		}
	}

	getRef(id: string): AgentRef | undefined {
		const job = this.#jobs.get(id);
		return job && this.#active(job) && job.ref === this.#host.registry.get(id) ? job.ref : undefined;
	}

	/** Capabilities require durable ownership, not server roster claims. */
	capabilities(id: string): WorkerViewCapabilities {
		const job = this.#jobs.get(id);
		const unavailable = (reason: string) => ({ available: false as const, reason });
		const reason =
			!job || !this.getRef(id)
				? "This Supervisor job is not owned by the current session"
				: job.execution.connection !== "connected"
					? "Supervisor observation is disconnected"
					: undefined;
		const live = reason ?? (job?.status !== "running" ? "This Supervisor execution has ended" : undefined);
		const prompting = live ?? (!job?.steerable ? "This Supervisor execution has no live RPC pipe" : undefined);
		const resumable =
			reason ??
			(job?.status === "running"
				? "This Supervisor execution is still running"
				: !job?.eventsComplete || !job.result
					? "The terminal transcript and result are still being captured"
					: !job.execution.sessionId ||
						  !job.execution.machine ||
						  !job.execution.model ||
						  // A vendor agent reports no effort: its session resumes on the model alone.
						  (!job.execution.thinking && !job.execution.agentBackend)
						? "Supervisor has not confirmed the session, host, model and effort required to resume"
						: undefined);
		return {
			steer: prompting ? unavailable(prompting) : { available: true },
			followUp: prompting ? unavailable(prompting) : { available: true },
			cancel: live ? unavailable(live) : { available: true },
			interrupt: unavailable("Supervisor cannot interrupt a turn; terminate the job from Agent Hub with x"),
			resume: resumable ? unavailable(resumable) : { available: true },
			images: unavailable("Supervisor prompt transport accepts text only"),
		};
	}

	async prompt(
		id: string,
		text: string,
		mode: "steer" | "followUp" | "aside" = "steer",
		options: { signal?: AbortSignal; source?: RpcPromptSource } = {},
	): Promise<void> {
		const job = this.#jobs.get(id);
		if (!job || !this.getRef(id)) throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		if (mode !== "steer" && mode !== "followUp" && mode !== "aside")
			throw new Error("Unsupported Supervisor prompt mode");
		// An aside, like a steer, needs only the live RPC pipe; it just does not abort the turn.
		const gate = mode === "aside" ? "steer" : mode;
		const capability = this.capabilities(id)[gate];
		if (!capability.available) throw new Error(capability.reason);
		// Refresh the live RPC-pipe guard; unlike result inspection this consumes no delivery.
		await this.inspect(id, "status", options.signal);
		const current = this.capabilities(id)[gate];
		if (!current.available) throw new Error(current.reason);
		await this.#host.sessionManager.flush();
		if (!this.#active(job)) throw new Error("Supervisor observer detached before prompt");
		const ready = this.capabilities(id)[gate];
		if (!ready.available) throw new Error(ready.reason);
		const payload = await this.#call(
			"prompt",
			{
				agent_id: id,
				text,
				mode: mode === "followUp" ? "follow_up" : mode,
				wait_for: "none",
				wait_seconds: 0,
				sender_session_id: this.#host.sessionManager.getSessionId(),
				caller_root_session_id: this.#rootSessionId,
				caller_session_id: this.#host.sessionManager.getSessionId(),
				...(options.source ? { from: options.source.from, source: options.source } : {}),
			},
			options.signal,
		);
		if (!this.#active(job)) throw new Error("Supervisor observer detached during prompt");
		if (payload.error) throw new Error(String(payload.error));
		if (payload.job_id !== id || payload.delivered !== true)
			throw new Error("Supervisor did not acknowledge prompt delivery");
	}

	async cancel(id: string): Promise<void> {
		const capability = this.capabilities(id).cancel;
		if (!capability.available) throw new Error(capability.reason);
		const payload = await this.inspect(id, "cancel");
		if (payload.status === "running") throw new Error("Supervisor has not acknowledged termination");
		if (payload.status !== "canceled" || payload.canceled !== true)
			throw new Error("Supervisor job had already ended without cancellation");
	}

	async resume(id: string, text?: string): Promise<string> {
		const job = this.#jobs.get(id);
		const capability = this.capabilities(id).resume;
		if (!job || !capability.available)
			throw new Error(capability.available ? "Supervisor job is not owned" : capability.reason);
		return this.#serialize(job, async () => {
			// A repeated navigation may select the successor, but submitted text must
			// never be acknowledged without delivery to an explicitly selected execution.
			for (const successor of this.#jobs.values()) {
				if (successor.link.resumedFrom !== id) continue;
				if (text !== undefined)
					throw new Error(
						`Supervisor job already resumed as ${successor.link.jobId}; select that execution to send this text`,
					);
				if (!this.getRef(successor.link.jobId))
					throw new Error(
						`Resumed Supervisor execution is not attached to the current worker view: ${successor.link.jobId}`,
					);
				return successor.link.jobId;
			}
			const current = this.capabilities(id).resume;
			if (!current.available) throw new Error(current.reason);
			const payload = await this.start(
				{
					// A linked or inherited job's recorded parent is another session; resuming
					// re-parents the new job to this session so its result delivers here and it can be acked.
					parentSessionId:
						job.link.linked || job.link.jobRootSessionId ? this.#rootSessionId : job.link.parentSessionId,
					parentAgentId: job.link.parentAgentId,
					parentToolCallId: `${job.link.parentToolCallId}:resume:${id}`,
				},
				{
					prompt: text ?? "Continue the previous task.",
					title: job.link.displayName ?? job.progress.description,
					// The server owns the complete launch contract, even after a restart
					// or adoption. A vendor session uses its backend's own resume API.
					...(job.execution.agentBackend ? {} : { resume_job_id: id }),
					session_id: job.execution.sessionId,
					machine: job.execution.machine,
					model: job.execution.model,
					thinking: job.execution.thinking,
					steerable: true,
				},
				undefined,
				{ job, scope: this.#scope, signal: this.#controller.signal },
				// A continued job keeps the contract its predecessor's spawn chose.
				job.link.workerResult,
			);
			if (typeof payload.job_id !== "string") throw new Error("Supervisor returned no resumed job identity");
			return payload.job_id;
		});
	}

	/**
	 * Owned children still executing on the Supervisor. A remote child owns no
	 * async-job row in this process, so a caller deciding whether anything is
	 * left to wait for must consult this instead of the async job manager.
	 * With `ownerAgentId`, only jobs spawned by that agent (its durable
	 * `parentAgentId`) count: a subagent never waits on its parent's jobs.
	 */
	running(ownerAgentId?: string): AgentRef[] {
		const out: AgentRef[] = [];
		for (const job of this.#jobs.values()) {
			if (!job.ref || job.ref.status !== "running") continue;
			if (ownerAgentId !== undefined && job.link.parentAgentId !== ownerAgentId) continue;
			if (this.getRef(job.link.jobId)) out.push(job.ref);
		}
		return out;
	}

	/**
	 * Owned jobs that have finished, in spawn order. With `ownerAgentId`, only jobs that agent spawned
	 * (its durable `parentAgentId`), as {@link running} counts them.
	 */
	ended(ownerAgentId?: string): SupervisorEndedJob[] {
		const out: SupervisorEndedJob[] = [];
		for (const job of this.#jobs.values()) {
			const status = job.status;
			if (status === "running") continue;
			if (job.link.adopted) continue;
			if (ownerAgentId !== undefined && job.link.parentAgentId !== ownerAgentId) continue;
			out.push({
				jobId: job.link.jobId,
				status,
				displayName: job.link.displayName,
				task: job.link.task,
				sessionId: job.execution.sessionId,
				parentAgentId: job.link.parentAgentId,
				resumedFrom: job.link.resumedFrom,
				createdAt: job.link.createdAt,
				endedAt: job.execution.endedAt,
				...(job.terminationReason ? { terminationReason: job.terminationReason } : {}),
			});
		}
		return out.sort((a, b) => a.createdAt - b.createdAt);
	}

	/** Whether this session tracks `id` in any state, owned, linked or adopted. */
	tracks(id: string): boolean {
		return this.#jobs.has(id);
	}

	/** Whether `id` is an observe-only child another process dispatched with this root's linkage. */
	isAdopted(id: string): boolean {
		return this.#jobs.get(id)?.link.adopted === true;
	}

	/**
	 * Arm discovery of Supervisor jobs another process linked to this root session (a workload run
	 * with `OMP_WORKLOAD_SPAWN=supervisor`), so they join the roster as observe-only children. Called
	 * on a launch signal: a bash command inherits this session's id and can start such a workload.
	 * Discovery runs only while armed: for {@link ADOPT_ARM_MS} after the last signal, and while an
	 * adopted job is still running.
	 */
	armAdoption(): void {
		if (this.#disposed || this.#host.isDisposed?.() || !this.#configuredUrl()) return;
		this.#adoptUntil = Date.now() + ADOPT_ARM_MS;
		this.#scheduleAdoption();
	}

	#adoptionArmed(): boolean {
		if (this.#disposed || !this.#url) return false;
		if (Date.now() < this.#adoptUntil) return true;
		for (const job of this.#jobs.values()) if (job.link.adopted && job.status === "running") return true;
		return false;
	}

	#scheduleAdoption(delay = ADOPT_POLL_MS): void {
		if (this.#adoptTimer || this.#disposed) return;
		const timer = setTimeout(() => {
			void this.#adoptLinked()
				.catch(error => logger.debug("Supervisor linked-job discovery failed", { error: String(error) }))
				.finally(() => {
					// A detach replaced or cleared this scan's timer; the new scope schedules its own.
					if (this.#adoptTimer !== timer) return;
					this.#adoptTimer = undefined;
					if (this.#adoptionArmed()) this.#scheduleAdoption();
				});
		}, delay);
		timer.unref?.();
		this.#adoptTimer = timer;
	}

	/** Scan Supervisor's job list newest-first, back to the previous horizon (first: this root's creation). */
	async #adoptLinked(): Promise<void> {
		await this.restore();
		if (!this.#active() || !this.#url) return;
		const scope = this.#scope;
		const root = this.#rootSessionId;
		const horizon = (this.#adoptHorizon || uuidv7Time(root)) - ADOPT_HORIZON_SLACK_MS;
		const candidates = [...this.#adoptRetry];
		this.#adoptRetry.clear();
		let newest = this.#adoptHorizon;
		for (let offset = 0; ;) {
			const limit = this.#adoptHorizon ? ADOPT_PAGE_LIMIT : ADOPT_FIRST_PAGE_LIMIT;
			const page = await this.#call("jobs", { limit, offset });
			if (!this.#active() || scope !== this.#scope) return;
			const rows = Array.isArray(page.jobs) ? page.jobs : [];
			let pastHorizon = false;
			for (const row of rows) {
				if (!isRecord(row) || typeof row.job_id !== "string" || !row.job_id.startsWith("sub_")) continue;
				const startedAt = parseExecutionTime(row.start_time) ?? 0;
				if (startedAt > 0 && startedAt < horizon) {
					pastHorizon = true;
					break;
				}
				newest = Math.max(newest, startedAt);
				const linked =
					Array.isArray(row.secondary_parents) &&
					row.secondary_parents.some(entry => isRecord(entry) && entry.root_session_id === root);
				if (
					(row.root_session_id !== root && !linked) ||
					this.#jobs.has(row.job_id) ||
					this.#adoptRejected.has(row.job_id)
				)
					continue;
				if (!candidates.includes(row.job_id)) candidates.push(row.job_id);
			}
			const next = page.next_offset;
			if (pastHorizon || rows.length === 0 || typeof next !== "number" || next <= offset) break;
			offset = next;
		}
		// With no newer job the horizon still moves to this root's creation, so later scans stay small.
		this.#adoptHorizon = Math.max(newest, this.#adoptHorizon || uuidv7Time(root));
		for (const jobId of candidates) await this.#adopt(jobId, scope);
		for (const job of this.#jobs.values()) {
			if (job.link.adopted && job.status === "running") this.#adoptUntil = Date.now() + ADOPT_ARM_MS;
		}
	}

	async #adopt(jobId: string, scope: string): Promise<void> {
		let payload: Record<string, unknown>;
		try {
			payload = await this.#call("status", { job_id: jobId });
		} catch (error) {
			this.#adoptRetry.add(jobId);
			logger.debug("Supervisor linked job not adopted yet", { jobId, error: String(error) });
			return;
		}
		if (!this.#active() || scope !== this.#scope || this.#jobs.has(jobId)) return;
		const parentSessionId = presentString(payload.parent_session_id);
		const parentAgentId = presentString(payload.parent_agent_id);
		const parentToolCallId = presentString(payload.parent_tool_call_id);
		const linked = (() => {
			if (!Array.isArray(payload.secondary_parents)) return undefined;
			for (const entry of payload.secondary_parents) {
				if (isRecord(entry) && entry.root_session_id === this.#rootSessionId) return entry;
			}
			return undefined;
		})();
		if (
			payload.job_id !== jobId ||
			(payload.root_session_id !== this.#rootSessionId && !linked) ||
			!parentSessionId ||
			!parentAgentId ||
			!parentToolCallId ||
			!supervisorStatus(payload.status)
		) {
			this.#adoptRejected.add(jobId);
			return;
		}
		// Ownership: a job naming THIS session as its direct parent was dispatched from this
		// conversation, by the `remote` tool or by a direct Supervisor `run` of its own, so its result
		// delivers here and its capture is acknowledged here. A job this session is a secondary parent
		// of (`linked`) delivers its result here too — the Supervisor fans out to every linked parent —
		// and shares steer/cancel control; only ack remains exclusive to the recorded owner. A job
		// under this root whose parent is another session (a workload dispatches as its own session)
		// stays observe-only: that dispatcher consumes the result.
		const owned = parentSessionId === this.#rootSessionId;
		const title = presentString(payload.title);
		const job = this.#newJob({
			jobId,
			rootSessionId: this.#rootSessionId,
			endpointId: this.#endpointId,
			parentSessionId,
			parentAgentId,
			parentToolCallId,
			task: title ?? jobId,
			index: this.#jobs.size,
			createdAt: parseExecutionTime(payload.start_time) ?? Date.now(),
			...(title ? { displayName: title } : {}),
			...(owned ? {} : linked ? { linked: true as const } : { adopted: true as const }),
			...(linked ? { jobRootSessionId: presentString(payload.root_session_id) } : {}),
		});
		try {
			await this.#persist(job, "spawn", payload);
		} catch (error) {
			this.#adoptRetry.add(jobId);
			logger.debug("Supervisor linked job adoption not journaled", { jobId, error: String(error) });
			return;
		}
		if (!this.#active() || scope !== this.#scope || this.#jobs.has(jobId)) return;
		this.#jobs.set(jobId, job);
		this.#apply(job, "spawn", payload);
		this.#register(job);
		this.#publish(job, true);
		this.#schedule(job, 0);
	}

	async start(
		owner: SupervisorJobOwner,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		resumeOrigin?: SupervisorResumeOrigin,
		workerResult?: WorkerResultMode,
	): Promise<Record<string, unknown>> {
		await this.restore();
		if (
			resumeOrigin &&
			(resumeOrigin.scope !== this.#scope ||
				resumeOrigin.signal !== this.#controller.signal ||
				!this.#active(resumeOrigin.job))
		)
			throw new Error("Supervisor resume belongs to a replaced worker view");
		for (const job of this.#jobs.values()) {
			if (
				job.link.parentSessionId === owner.parentSessionId &&
				job.link.parentAgentId === owner.parentAgentId &&
				job.link.parentToolCallId === owner.parentToolCallId &&
				job.receipt
			)
				return job.receipt;
		}
		const key = JSON.stringify([this.#scope, owner.parentSessionId, owner.parentAgentId, owner.parentToolCallId]);
		const existing = this.#starts.get(key);
		if (existing) return existing;
		const failure = this.#launchFailures.get(
			JSON.stringify([
				this.#rootSessionId,
				this.#endpointId,
				owner.parentSessionId,
				owner.parentAgentId,
				owner.parentToolCallId,
			]),
		);
		if (failure) throw failure;
		const pending = this.#start(owner, args, signal, resumeOrigin, workerResult);
		this.#starts.set(key, pending);
		try {
			return await pending;
		} finally {
			if (this.#starts.get(key) === pending) this.#starts.delete(key);
		}
	}

	async #start(
		owner: SupervisorJobOwner,
		args: Record<string, unknown>,
		signal?: AbortSignal,
		resumeOrigin?: SupervisorResumeOrigin,
		workerResult?: WorkerResultMode,
	): Promise<Record<string, unknown>> {
		if (!this.#active() || !this.#url) throw new Error("Supervisor observation is unavailable in this session");
		if (
			!owner.parentAgentId ||
			!owner.parentSessionId ||
			!owner.parentToolCallId ||
			typeof args.prompt !== "string"
		) {
			throw new Error("Supervisor spawn requires durable parent identity and a task");
		}
		const scope = this.#scope;
		const launchKey = JSON.stringify([
			this.#rootSessionId,
			this.#endpointId,
			owner.parentSessionId,
			owner.parentAgentId,
			owner.parentToolCallId,
		]);
		await this.#host.sessionManager.ensureOnDisk();
		await this.#host.sessionManager.flush();
		if (!this.#active() || scope !== this.#scope) throw new Error("Parent session changed before Supervisor spawn");
		if (
			resumeOrigin &&
			(resumeOrigin.scope !== this.#scope ||
				resumeOrigin.signal !== this.#controller.signal ||
				!this.#active(resumeOrigin.job))
		)
			throw new Error("Supervisor resume belongs to a replaced worker view");
		const task = args.prompt;
		const name = supervisorAgentName({
			requested: presentString(args.name),
			title: presentString(args.title),
			task,
		});
		// The job receives the contract; its link keeps the original task for respawn checks.
		const runArgs: Record<string, unknown> = {
			...args,
			title: name,
			...(workerResult ? { prompt: workerResultPrompt(task, workerResult) } : {}),
		};
		delete runArgs.name;
		// A launch without the caller's own policy (a resume) carries the owning session's.
		if (runArgs.caller_model_policy === undefined) {
			const callerModelPolicy = supervisorCallerModelPolicy(this.#host.settings, this.#host.modelRegistry);
			if (callerModelPolicy) runArgs.caller_model_policy = callerModelPolicy;
		}
		const wave = presentString(args.wave);
		delete runArgs.wave;
		const payload = await this.#call(
			"run",
			{
				...runArgs,
				parent_session_id: owner.parentSessionId,
				root_session_id: this.#rootSessionId,
				parent_agent_id: owner.parentAgentId,
				parent_tool_call_id: owner.parentToolCallId,
			},
			signal,
		);
		const jobId = typeof payload.job_id === "string" ? payload.job_id : "";
		if (!jobId.startsWith("sub_"))
			throw new Error("Supervisor returned no job id; inspect Supervisor before retrying");
		this.#launchFailures.set(
			launchKey,
			new Error(`Supervisor accepted ${jobId}, but durable ownership was not confirmed. Do not respawn it.`),
		);
		if (!this.#active(resumeOrigin?.job) || scope !== this.#scope) {
			throw new Error(`Supervisor accepted ${jobId}, but its parent session changed; do not respawn it`);
		}
		// An idempotent replay names a job an earlier launch started. It is tracked at most once:
		// already here (any status) or launched under another parent, nothing new is tracked.
		const replay = payload.idempotent_replay === true;
		const existing = this.#jobs.get(jobId);
		if (
			replay &&
			(existing ||
				payload.root_session_id !== this.#rootSessionId ||
				payload.parent_session_id !== owner.parentSessionId ||
				payload.parent_agent_id !== owner.parentAgentId ||
				typeof payload.parent_tool_call_id !== "string")
		) {
			this.#launchFailures.delete(launchKey);
			return payload;
		}
		const link: SupervisorJobLink = {
			...owner,
			// A replay this parent launched before its linkage was journaled keeps the original call.
			...(replay ? { parentToolCallId: payload.parent_tool_call_id as string } : {}),
			jobId,
			rootSessionId: this.#rootSessionId,
			endpointId: this.#endpointId,
			task: args.prompt,
			index: this.#jobs.size,
			createdAt: Date.now(),
			displayName: name,
			...(resumeOrigin ? { resumedFrom: resumeOrigin.job.link.jobId } : {}),
			...(wave ? { wave } : {}),
			...(workerResult ? { workerResult } : {}),
		};
		this.#assertIdentity(link, payload);
		if (existing) {
			this.#launchFailures.delete(launchKey);
			return payload;
		}
		const job = this.#newJob(link);
		try {
			await this.#persist(job, "spawn", payload);
		} catch (error) {
			const failure = new Error(
				`Supervisor accepted ${jobId}, but linkage persistence failed: ${String(error)}. Do not respawn it.`,
			);
			this.#launchFailures.set(launchKey, failure);
			throw failure;
		}
		if (!this.#active(resumeOrigin?.job) || scope !== this.#scope)
			throw new Error(`Parent changed after Supervisor accepted ${jobId}`);
		this.#jobs.set(jobId, job);
		this.#apply(job, "spawn", payload);
		this.#register(job);
		this.#publish(job, true);
		this.#schedule(job, 0);
		this.#launchFailures.delete(launchKey);
		return payload;
	}

	/** Owned operations reconcile the same projection used by UI controls. */
	async inspect(
		id: string,
		operation: "status" | "result" | "cancel",
		signal?: AbortSignal,
	): Promise<Record<string, unknown>> {
		await this.restore();
		const job = this.#jobs.get(id);
		if (!job || !this.getRef(id)) throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		return this.#serialize(job, async () => {
			if (operation === "cancel") {
				const capability = this.capabilities(id).cancel;
				if (!capability.available) throw new Error(capability.reason);
				await this.#host.sessionManager.flush();
				if (!this.#active(job)) throw new Error("Parent session changed before Supervisor cancellation");
			}
			const cancelArgs =
				operation === "cancel"
					? {
							job_id: id,
							caller_root_session_id: this.#rootSessionId,
							caller_session_id: this.#host.sessionManager.getSessionId(),
						}
					: operation === "result"
						? { job_id: id, max_chars: SUPERVISOR_RESULT_MAX_CHARS }
						: { job_id: id };
			const payload = await this.#call(operation, cancelArgs, signal);
			if (!this.#active(job)) throw new Error("Parent session changed during Supervisor operation");
			if (operation === "cancel") {
				if (payload.job_id !== id || !supervisorStatus(payload.status))
					throw new Error("Invalid Supervisor cancel acknowledgement");
			} else this.#assertIdentity(job.link, payload);
			const action =
				operation === "result" && job.eventsComplete && payload.status !== "running" ? "result" : "state";
			await this.#persist(job, action, payload);
			this.#apply(job, action, payload);
			updateLiveRetry(job.progress, payload);
			if (operation === "result" && job.result) {
				await this.#persist(job, "consumed");
				job.consumed = true;
				job.accepted = true;
			}
			void this.#acknowledgeCapture(job);
			this.#publish(job);
			this.#schedule(job, 0);
			return payload;
		});
	}

	/**
	 * The checked worker report of an owned job whose spawn opted into a contract, for an explicit
	 * `result` payload. Undefined for a plain job or a result that is not final.
	 */
	async workerReport(
		id: string,
		result: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<SupervisorWorkerReport | undefined> {
		const job = this.#jobs.get(id);
		if (!job || !this.getRef(id)) throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		const verdict = this.#workerReport(job, result);
		return verdict && untilAborted(verdict, signal);
	}

	/**
	 * A terminal result checked against the job's contract. Only a completed run's whole report is
	 * read; a failed, canceled or timed-out run keeps its diagnostics as plain text. One check per
	 * report text, shared by delivery and `result`, so a Lean proof is not checked twice.
	 */
	#workerReport(job: ObservedJob, result: Record<string, unknown>): Promise<SupervisorWorkerReport> | undefined {
		const mode = job.link.workerResult;
		const status = supervisorStatus(result.status);
		if (!mode || !status || status === "running") return undefined;
		if (status !== "done") {
			const ended = status === "error" ? "in error" : status === "timed_out" ? "timed out" : "canceled";
			return Promise.resolve<SupervisorWorkerReport>({
				mode,
				state: "unavailable",
				reason: `the job ended ${ended}, so its text was not read as a worker report`,
			});
		}
		if (result.truncated === true)
			return Promise.resolve<SupervisorWorkerReport>({
				mode,
				state: "unavailable",
				reason: "the Supervisor cut the final report, so it is not the whole JSON object",
			});
		const report = typeof result.report === "string" ? result.report.trim() : "";
		if (job.workerCheck?.report === report) return job.workerCheck.verdict;
		const check = { report, verdict: this.#checkWorkerReport(report, mode) };
		job.workerCheck = check;
		// An aborted check (observer teardown) says nothing about the report: the next read checks again.
		check.verdict.catch(() => {
			if (job.workerCheck === check) job.workerCheck = undefined;
		});
		return check.verdict;
	}

	async #checkWorkerReport(report: string, mode: WorkerResultMode): Promise<SupervisorWorkerReport> {
		if (!report) return { mode, state: "invalid", error: "the job left no final report" };
		let value: unknown;
		try {
			value = JSON.parse(report);
		} catch {
			return { mode, state: "invalid", error: "the final report is not one standalone JSON object" };
		}
		if (!isRecord(value)) return { mode, state: "invalid", error: "the final report is JSON but not an object" };
		const signal = this.#controller.signal;
		try {
			return { mode, state: "valid", value: await validateWorkerResult(value, mode, signal) };
		} catch (error) {
			signal.throwIfAborted();
			return { mode, state: "invalid", error: errorMessage(error) };
		}
	}

	/** Observer teardown never cancels an independently owned Supervisor execution. */
	dispose(): void {
		this.#flushPendingCheckpointsSync();
		this.#disposed = true;
		this.#detach();
	}

	/**
	 * Orderly shutdown keeps the observed cursor so the next restore does not re-read events.
	 * Only the still-current root journal accepts it; a crash simply leaves the older cursor.
	 */
	#flushPendingCheckpointsSync(): void {
		if (this.#disposed || !this.#url || this.#rootSessionId !== this.rootSessionId) return;
		for (const job of this.#jobs.values()) {
			const pending = job.pendingCheckpoint;
			if (!pending || job.link.rootSessionId !== this.#rootSessionId || job.link.endpointId !== this.#endpointId)
				continue;
			job.pendingCheckpoint = undefined;
			try {
				this.#host.sessionManager.appendCustomEntry(SUPERVISOR_JOB_ENTRY, {
					version: 1,
					rootSessionId: this.#rootSessionId,
					endpointId: this.#endpointId,
					jobId: job.link.jobId,
					action: "checkpoint",
					checkpoint: this.#stored(pending.checkpoint),
				} satisfies JournalRecord);
			} catch (error) {
				logger.debug("Supervisor cursor not persisted at shutdown", {
					jobId: job.link.jobId,
					error: String(error),
				});
			}
		}
	}

	#detach(): void {
		this.#controller.abort(new Error("Supervisor observer detached"));
		this.#controller = new AbortController();
		for (const job of this.#jobs.values()) {
			clearTimeout(job.timer);
			clearTimeout(job.ackTimer);
			if (job.ref) this.#host.registry.unregister(job.link.jobId, job.ref);
			job.listeners.clear();
		}
		this.#jobs.clear();
		this.#starts.clear();
		clearTimeout(this.#adoptTimer);
		this.#adoptTimer = undefined;
		this.#adoptHorizon = 0;
		this.#adoptRejected.clear();
		this.#adoptRetry.clear();
	}

	#newJob(link: SupervisorJobLink): ObservedJob {
		const named: SupervisorJobLink = {
			...link,
			displayName: supervisorAgentName({ requested: link.displayName, task: link.task }),
		};
		return {
			link: named,
			execution: {
				backend: "supervisor",
				jobId: named.jobId,
				status: "running",
				connection: "disconnected",
				name: named.displayName,
			},
			status: "running",
			steerable: false,
			progress: initialSupervisorProgress(named.jobId, named.task, named.index),
			cursor: 0,
			transcript: [],
			hydrated: false,
			transcriptBytes: 0,
			transcriptBase: 0,
			eventsComplete: false,
			captureErrors: new Set(),
			captureLost: false,
			failures: 0,
			logGoneFailures: 0,
			consumed: false,
			captureAcknowledged: false,
			refetchEvents: false,
			ackAttempt: 0,
			acking: false,
			accepted: false,
			acknowledgementAppended: false,
			view: new SupervisorViewState(),
			assembler: new SupervisorMessageAssembler(),
			listeners: new Set(),
			delivering: false,
			refreshing: false,
			terminalPublished: false,
			tail: Promise.resolve(),
		};
	}

	#register(job: ObservedJob): void {
		const registry = this.#host.registry;
		// get() also resolves virtual peers, so only stored refs can collide.
		if (registry.list().some(ref => ref.id === job.link.jobId)) {
			throw new Error(`Supervisor job id is already registered in another scope: ${job.link.jobId}`);
		}
		const observer = this;
		const ensureAttached = () => {
			if (!this.#active(job) || !this.getRef(job.link.jobId))
				throw new Error("External agent belongs to a different session");
		};
		const external: ExternalAgentControls = {
			get messages() {
				ensureAttached();
				observer.#hydrate(job);
				return job.view.messages;
			},
			get capabilities() {
				if (!observer.#active(job)) {
					const unavailable = {
						available: false as const,
						reason: "External agent belongs to a different session",
					};
					return {
						steer: unavailable,
						followUp: unavailable,
						cancel: unavailable,
						interrupt: unavailable,
						resume: unavailable,
						images: unavailable,
					};
				}
				return observer.capabilities(job.link.jobId);
			},
			readTranscript: async fromByte => {
				if (!this.#active(job) || !this.getRef(job.link.jobId))
					throw new Error("External transcript belongs to a different session");
				if (!Number.isSafeInteger(fromByte) || fromByte < 0)
					throw new Error("Transcript offset must be a nonnegative integer");
				const newSize = job.transcriptBase + job.transcriptBytes;
				const reset = fromByte < job.transcriptBase || fromByte > newSize;
				const start = reset ? 0 : fromByte - job.transcriptBase;
				job.transcriptCache ??= Buffer.from(this.#hydrate(job).join(""));
				return {
					text: job.transcriptCache.subarray(start).toString("utf8"),
					newSize,
					...(reset ? { reset: true } : {}),
				};
			},
			subscribe: listener => {
				if (!this.#active(job) || !this.getRef(job.link.jobId))
					throw new Error("External agent belongs to a different session");
				this.#hydrate(job);
				job.listeners.add(listener);
				listener(job.view.snapshot());
				return () => {
					job.listeners.delete(listener);
				};
			},
			steer: async text => {
				ensureAttached();
				await this.prompt(job.link.jobId, text);
			},
			followUp: async text => {
				ensureAttached();
				await this.prompt(job.link.jobId, text, "followUp");
			},
			cancel: async () => {
				ensureAttached();
				await this.cancel(job.link.jobId);
			},
			resume: async text => {
				ensureAttached();
				return this.resume(job.link.jobId, text);
			},
		};
		job.ref = registry.register({
			id: job.link.jobId,
			displayName: job.link.displayName ?? oneLineLabel(job.link.task),
			sessionTitle: job.execution.sessionTitle,
			kind: "external",
			session: null,
			sessionFile: null,
			parentId: job.link.parentAgentId,
			parentSessionId: job.link.parentSessionId,
			rootSessionId: job.link.rootSessionId,
			execution: { ...job.execution },
			external,
			createdAt: job.link.createdAt,
			deliverExternal: async (message, options) => {
				if (!this.#active(job) || !this.getRef(job.link.jobId))
					throw new Error("External agent belongs to a different session");
				await this.inspect(job.link.jobId, "status");
				const capability = this.capabilities(job.link.jobId).steer;
				if (!capability.available) throw new Error(capability.reason);
				await this.#host.sessionManager.flush();
				if (!this.#active(job)) throw new Error("External agent belongs to a different session");
				const outcome = await callSupervisorPrompt({
					fetchImpl: this.#host.fetch ?? fetch,
					mcpUrl: this.#url,
					callerToken: supervisorCallerToken(this.#host.settings),
					agentId: job.link.jobId,
					text: message.body,
					from: message.from,
					fromPeer: message.fromPeer,
					senderSessionId: options?.senderSessionId,
					mode: message.from === job.link.parentAgentId ? "steer" : "aside",
					awaitReply: options?.expectsReply === true,
					timeoutMs: options?.timeoutMs,
					signal: options?.signal
						? AbortSignal.any([options.signal, this.#controller.signal])
						: this.#controller.signal,
				});
				if (!outcome.ok) throw new Error(outcome.error ?? "Supervisor delivery failed");
				return outcome.replyText;
			},
		});
	}

	#serialize<T>(job: ObservedJob, operation: () => Promise<T>): Promise<T> {
		const next = job.tail.then(() => {
			if (!this.#active(job)) throw new Error("Supervisor observer is no longer active");
			return operation();
		});
		job.tail = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	async #call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>> {
		const controller = this.#controller;
		const result = await callSupervisorTool(this.#host.fetch ?? fetch, this.#url, name, args, {
			timeoutMs: CALL_TIMEOUT_MS,
			signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
			callerToken: supervisorCallerToken(this.#host.settings),
		});
		if (!result.ok) throw new Error(result.error ?? `Supervisor ${name} failed`);
		if (controller.signal.aborted || controller !== this.#controller)
			throw new Error("Supervisor observer detached during request");
		return supervisorPayload(result.result);
	}

	#assertIdentity(link: SupervisorJobLink, payload: Record<string, unknown>): void {
		if (
			payload.job_id !== link.jobId ||
			payload.parent_session_id !== link.parentSessionId ||
			payload.root_session_id !== (link.jobRootSessionId ?? link.rootSessionId) ||
			payload.parent_agent_id !== link.parentAgentId ||
			payload.parent_tool_call_id !== link.parentToolCallId ||
			!supervisorStatus(payload.status)
		) {
			throw new Error(`Supervisor job identity does not match its durable parent: ${link.jobId}`);
		}
	}

	async #persist(
		job: ObservedJob,
		action: JournalRecord["action"],
		payload?: Record<string, unknown>,
		checkpoint?: SupervisorCheckpoint,
	): Promise<void> {
		const scope = this.#scope;
		const controller = this.#controller;
		if (
			!this.#active() ||
			job.link.rootSessionId !== this.#rootSessionId ||
			job.link.endpointId !== this.#endpointId
		) {
			throw new Error("Supervisor persistence belongs to a replaced parent session");
		}
		const journal = this.#host.sessionManager;
		await journal.ensureOnDisk();
		// Launch, delivery and ack must not outrun a failed earlier write. A checkpoint follows this
		// observer's own flushed records, and the flush after its append reports any failure.
		if (action !== "checkpoint") await journal.flush();
		if (action === "consumed" && job.acknowledgementAppended) {
			if (!this.#active(job) || scope !== this.#scope || controller !== this.#controller)
				throw new Error("Parent session changed during Supervisor acknowledgement");
			return;
		}
		if (!this.#active() || scope !== this.#scope || controller !== this.#controller)
			throw new Error("Parent session changed before Supervisor persistence");
		// Status reads of a finished or idle job return the same payload every time: journal it once.
		const stateKey = action === "state" && payload ? JSON.stringify(payload) : undefined;
		if (stateKey !== undefined && stateKey === job.journaledState) return;
		if (action === "result") job.terminalEvents ??= job.view.terminalEvents(job.status);
		// Lines held in a pending checkpoint already precede this record in the live transcript;
		// any appended checkpoint carries that coalesced window, merged by the caller.
		const pending = job.pendingCheckpoint;
		job.pendingCheckpoint = undefined;
		if (pending && action !== "checkpoint") {
			journal.appendCustomEntry(SUPERVISOR_JOB_ENTRY, {
				version: 1,
				rootSessionId: this.#rootSessionId,
				endpointId: this.#endpointId,
				jobId: job.link.jobId,
				action: "checkpoint",
				checkpoint: this.#stored(pending.checkpoint),
			} satisfies JournalRecord);
		}
		journal.appendCustomEntry(SUPERVISOR_JOB_ENTRY, {
			version: 1,
			rootSessionId: this.#rootSessionId,
			endpointId: this.#endpointId,
			jobId: job.link.jobId,
			action,
			...(action === "spawn" ? { link: job.link } : {}),
			...(payload ? { payload } : {}),
			...(checkpoint ? { checkpoint: this.#stored(checkpoint) } : {}),
			...(action === "result" ? { terminalEvents: job.terminalEvents } : {}),
		} satisfies JournalRecord);
		if (action === "consumed") job.acknowledgementAppended = true;
		if (stateKey !== undefined) job.journaledState = stateKey;
		await journal.flush();
		if (!this.#active() || scope !== this.#scope || controller !== this.#controller)
			throw new Error("Parent session changed during Supervisor persistence");
	}

	/**
	 * The checkpoint as journaled: its transcript lines go to a blob pack, written before the
	 * parent entry that references them, so the session file keeps cursors, counts and state.
	 */
	#stored(checkpoint: SupervisorCheckpoint): SupervisorCheckpoint {
		if (checkpoint.lines.length === 0) return checkpoint;
		return packedCheckpoint(checkpoint, data => this.#host.sessionManager.putPackedSync(data));
	}

	/** Append one line; the view parses it only once hydrated, or on hydration. */
	#pushTranscriptLine(job: ObservedJob, line: string, entry?: unknown): void {
		job.transcript.push(line);
		job.transcriptBytes += Buffer.byteLength(line);
		job.transcriptCache = undefined;
		if (job.hydrated) pushTranscriptMessage(job.view, entry ?? JSON.parse(line));
	}

	/**
	 * Read the journaled segments of a job's transcript and build its view messages, once. Restore
	 * defers this to the first inspection or subscription. Returns the transcript lines.
	 */
	#hydrate(job: ObservedJob): string[] {
		if (job.hydrated) return job.transcript as string[];
		const lines: string[] = [];
		for (const part of job.transcript) {
			if (typeof part === "string") lines.push(part);
			else lines.push(...this.#segmentLines(job, part));
		}
		job.transcript = lines;
		job.transcriptCache = undefined;
		let unreadable = 0;
		for (const line of lines) {
			// A padded placeholder for an unreadable segment is blank; it holds no message.
			if (line.trim().length === 0) continue;
			try {
				pushTranscriptMessage(job.view, JSON.parse(line));
			} catch {
				unreadable++;
			}
		}
		if (unreadable > 0)
			logger.warn("Skipped unreadable Supervisor transcript lines", { jobId: job.link.jobId, unreadable });
		if (job.pendingReport !== undefined) job.view.dropRepeatedReport(job.pendingReport);
		job.pendingReport = undefined;
		job.hydrated = true;
		return lines;
	}

	/**
	 * Lines of a journaled segment. One that cannot be read becomes a capture note padded to the
	 * segment's journaled size, so later transcript byte offsets still point where readers expect.
	 */
	#segmentLines(job: ObservedJob, segment: PackedLinesRef): string[] {
		let data: Buffer | null;
		let failure: string | undefined;
		try {
			data = this.#host.sessionManager.getPackedSync(segment.ref);
		} catch (error) {
			data = null;
			failure = String(error);
		}
		if (data) return splitTranscriptLines(data.toString("utf8"));
		logger.warn("Supervisor transcript segment is unavailable", {
			jobId: job.link.jobId,
			ref: segment.ref,
			...(failure ? { error: failure } : {}),
		});
		const note = JSON.stringify(
			this.#captureNote(job, `${segment.count} journaled transcript lines are unavailable`),
		);
		const padding = segment.bytes - Buffer.byteLength(note) - 1;
		// JSON allows trailing spaces; a segment too small for the note keeps only its size, as a blank line.
		return [padding >= 0 ? `${note}${" ".repeat(padding)}\n` : `${" ".repeat(segment.bytes - 1)}\n`];
	}

	#appendTranscript(job: ObservedJob, entry: Record<string, unknown>): void {
		this.#pushTranscriptLine(job, `${JSON.stringify(entry)}\n`, entry);
	}

	#applyMetadata(execution: ExternalAgentExecution, progress: AgentProgress, payload: Record<string, unknown>): void {
		for (const [field, key] of [
			["machine", "machine"],
			["sessionId", "session_id"],
		] as const) {
			if (typeof payload[key] === "string" && payload[key]) execution[field] = payload[key];
		}
		if (typeof payload.session_title === "string") {
			execution.sessionTitle = payload.session_title.trim() ? payload.session_title : undefined;
		}
		for (const [field, key] of [
			["startedAt", "start_time"],
			["endedAt", "end_time"],
		] as const) {
			const time = parseExecutionTime(payload[key]);
			if (time !== undefined) execution[field] = time;
		}
		// Cancellation receipts acknowledge termination, not current model state.
		if (typeof payload.canceled !== "boolean") {
			execution.model =
				typeof payload.model_resolved === "string" && payload.model_resolved ? payload.model_resolved : undefined;
			execution.thinking = effectiveSupervisorThinking(payload.thinking);
			// Sticky on the backend: once a turn ran elsewhere the job stays marked.
			execution.fallback = payload.fallback === true ? true : undefined;
			execution.fallbackFrom =
				typeof payload.fallback_from === "string" && payload.fallback_from ? payload.fallback_from : undefined;
			execution.agentBackend =
				typeof payload.backend === "string" && payload.backend ? payload.backend : execution.agentBackend;
		}
		execution.connection = "connected";
		progress.resolvedModel = execution.model;
		progress.resolvedModelIdentity = execution.model;
		progress.resolvedModelIsFallback = execution.fallback;
		progress.resolvedThinkingLevel = effectiveSupervisorThinking(execution.thinking);
		const status =
			payload.termination_reason === "timed_out" && payload.status !== "running"
				? "timed_out"
				: supervisorStatus(payload.status);
		// A running observation is not a terminal duration. Forget it on transition
		// unless the backend provides the actual ended execution span.
		if (status && execution.status === "running" && status !== "running") execution.durationMs = undefined;
		if (
			typeof payload.elapsed_s === "number" &&
			Number.isFinite(payload.elapsed_s) &&
			payload.elapsed_s >= 0 &&
			(execution.status === "running" || execution.durationMs === undefined)
		)
			execution.durationMs = payload.elapsed_s * 1000;
		if (
			status &&
			status !== "running" &&
			(execution.status === "running" || execution.durationMs === undefined) &&
			execution.startedAt !== undefined &&
			execution.endedAt !== undefined &&
			execution.endedAt >= execution.startedAt
		)
			execution.durationMs = execution.endedAt - execution.startedAt;
		if (status) execution.status = status;
		progress.durationMs = execution.durationMs ?? 0;
		if (typeof payload.last_tool === "string" && payload.last_tool)
			progress.lastIntent = oneLineLabel(payload.last_tool);
	}

	#captureNote(job: ObservedJob, error: string): Record<string, unknown> {
		return {
			type: "message",
			id: `${job.link.jobId}:capture:${Bun.hash(error).toString(16)}`,
			parentId: null,
			timestamp: new Date(job.link.createdAt).toISOString(),
			message: {
				role: "custom",
				customType: "supervisor-capture-error",
				content: `Capture incomplete: ${error}`,
				display: true,
				details: { captureError: error },
				timestamp: job.link.createdAt,
			},
		};
	}
	#project(
		draft: SupervisorMessageAssembler,
		rows: SupervisorEventPage["events"],
	): Map<number, SupervisorSessionEvent | undefined> {
		const projected = new Map<number, SupervisorSessionEvent | undefined>();
		for (const row of rows) projected.set(row.cursor, supervisorSessionEvent(row.event, draft));
		return projected;
	}

	#checkpoint(
		job: ObservedJob,
		page: SupervisorEventPage,
		payload: Record<string, unknown>,
		projected: Map<number, SupervisorSessionEvent | undefined>,
	): SupervisorCheckpoint {
		const progress = page.reset
			? initialSupervisorProgress(job.link.jobId, job.link.task, job.link.index)
			: {
					...job.progress,
					recentTools: [...job.progress.recentTools],
					recentOutput: [...job.progress.recentOutput],
				};
		const execution = { ...job.execution };
		const lines: string[] = [];
		let viewFromCursor = page.reset ? undefined : job.viewFromCursor;
		for (const row of page.events) {
			const event = projected.get(row.cursor);
			// Delta frames carry only `{ role }`. Progress needs the reconstructed message.
			const progressRow =
				event && (event.type === "message_update" || event.type === "message_end")
					? { ...row, event: event as unknown as Record<string, unknown> }
					: row;
			projectSupervisorEvent(progressRow, progress, execution, entry => lines.push(`${JSON.stringify(entry)}\n`));
			if (event) {
				if (event.type === "agent_end" || event.type === "agent_pause" || event.type === "turn_end")
					viewFromCursor = undefined;
				else if (event.type !== "model_changed" && event.type !== "thinking_level_changed")
					viewFromCursor ??= page.from_cursor;
			}
		}
		this.#applyMetadata(execution, progress, payload);
		const status = execution.status ?? supervisorStatus(payload.status)!;
		if (execution.model && (page.reset || execution.model !== job.execution.model)) {
			lines.push(`${JSON.stringify({ type: "model_change", model: execution.model })}\n`);
		}
		const captureError =
			typeof payload.capture_error === "string" && payload.capture_error ? payload.capture_error : undefined;
		if (captureError) {
			progress.lastIntent = oneLineLabel(`Capture incomplete: ${captureError}`);
			if (page.reset || !job.captureErrors.has(captureError)) {
				lines.push(`${JSON.stringify(this.#captureNote(job, captureError))}\n`);
			}
		}
		const transcriptBase = page.reset ? job.transcriptBase + job.transcriptBytes + 1 : job.transcriptBase;
		if (!Number.isSafeInteger(transcriptBase)) throw new Error("External transcript cursor exhausted");
		return {
			fromCursor: page.from_cursor,
			cursor: page.next_cursor,
			viewFromCursor,
			reset: page.reset,
			transcriptBase,
			lines,
			captureError,
			eventsComplete: status !== "running" && page.stream_closed && !page.has_more,
			status,
			execution,
			progress: progressState(progress),
		};
	}

	#applyCheckpoint(job: ObservedJob, checkpoint: SupervisorCheckpoint): void {
		if (
			checkpoint.execution.jobId !== job.link.jobId ||
			checkpoint.fromCursor !== (checkpoint.reset ? 0 : job.cursor) ||
			checkpoint.transcriptBase !==
				(checkpoint.reset ? job.transcriptBase + job.transcriptBytes + 1 : job.transcriptBase)
		) {
			throw new Error("Supervisor checkpoint does not extend the current transcript");
		}
		if (checkpoint.reset) {
			job.transcript = [];
			job.transcriptBytes = 0;
			job.transcriptBase = checkpoint.transcriptBase;
			job.transcriptCache = undefined;
			job.view.reset();
			job.pendingReport = undefined;
			job.terminalEvents = undefined;
		}
		if (checkpoint.linesRef) {
			// Offsets advance by the journaled size even if the segment cannot be read back.
			job.transcriptBytes += checkpoint.linesRef.bytes;
			job.transcriptCache = undefined;
			if (job.hydrated) {
				for (const line of this.#segmentLines(job, checkpoint.linesRef)) {
					job.transcript.push(line);
					if (line.trim().length > 0) pushTranscriptMessage(job.view, JSON.parse(line));
				}
			} else job.transcript.push(checkpoint.linesRef);
		}
		for (const line of checkpoint.lines) this.#pushTranscriptLine(job, line);
		job.cursor = checkpoint.cursor;
		job.viewFromCursor = checkpoint.viewFromCursor;
		job.eventsComplete = checkpoint.eventsComplete;
		job.status = checkpoint.status;
		if (checkpoint.captureError) job.captureErrors.add(checkpoint.captureError);
		if (checkpoint.captureLost) job.captureLost = true;
		const {
			machine,
			sessionId,
			sessionTitle,
			startedAt,
			endedAt,
			model,
			thinking,
			agentBackend,
			fallback,
			fallbackFrom,
			name,
		} = checkpoint.execution;
		job.execution = {
			backend: "supervisor",
			jobId: job.link.jobId,
			name: name ?? job.link.displayName,
			machine,
			sessionId,
			sessionTitle,
			startedAt,
			endedAt,
			model,
			thinking: effectiveSupervisorThinking(thinking),
			agentBackend,
			fallback,
			fallbackFrom,
			connection: "connected",
			status: checkpoint.status,
			durationMs: checkpoint.execution.durationMs,
		};
		const {
			toolCount,
			requests,
			tokens,
			cost,
			durationMs,
			contextTokens,
			currentTool,
			currentToolArgs,
			currentToolStartMs,
			lastIntent,
			recentTools,
			recentOutput,
		} = checkpoint.progress;
		job.progress = {
			...initialSupervisorProgress(job.link.jobId, job.link.task, job.link.index),
			description: oneLineLabel(job.link.task),
			toolCount,
			requests,
			tokens,
			cost,
			durationMs,
			contextTokens,
			currentTool,
			currentToolArgs,
			currentToolStartMs,
			lastIntent,
			recentTools,
			recentOutput,
			resolvedModel: model,
			resolvedModelIdentity: model,
			resolvedModelIsFallback: fallback,
			resolvedThinkingLevel: effectiveSupervisorThinking(thinking),
		};
	}

	#apply(job: ObservedJob, action: unknown, payload: Record<string, unknown>, terminalEvents?: unknown): void {
		if (action === "spawn") job.receipt = payload;
		if (action !== "spawn" && action !== "state" && action !== "result") return;
		const frozenDuration = job.execution.durationMs;
		this.#applyMetadata(job.execution, job.progress, payload);
		if (job.result) {
			job.execution.status = job.status;
			job.execution.durationMs = frozenDuration;
			job.progress.durationMs = frozenDuration ?? 0;
		}
		job.status = job.execution.status ?? job.status;
		if (job.status !== "running" && typeof payload.termination_reason === "string" && payload.termination_reason) {
			job.terminationReason = payload.termination_reason;
		}
		if (typeof payload.steerable === "boolean") job.steerable = payload.steerable;
		if (typeof payload.capture_error === "string" && payload.capture_error) {
			job.progress.lastIntent = oneLineLabel(`Capture incomplete: ${payload.capture_error}`);
			if (!job.captureErrors.has(payload.capture_error)) {
				this.#appendTranscript(job, this.#captureNote(job, payload.capture_error));
				job.captureErrors.add(payload.capture_error);
			}
		}
		if (action === "result" && job.eventsComplete && job.status !== "running") {
			if (!job.result) {
				const frames = Array.isArray(terminalEvents) ? terminalEvents : (job.terminalEvents ?? []);
				for (let index = 0; index < frames.length; index++) {
					const frame: unknown = frames[index];
					if (!isRecord(frame)) continue;
					const event = supervisorSessionEvent(frame, job.assembler);
					if (!event || event.type === "model_changed" || event.type === "thinking_level_changed") continue;
					projectSupervisorEvent(
						{ cursor: job.cursor + index + 1, event: frame },
						job.progress,
						job.execution,
						entry => this.#appendTranscript(job, entry),
					);
					job.view.apply(event);
					if (!job.ref || !this.#active(job)) continue;
					emitSubagentFrame(this.#host.eventBus, this.#host.subagentEventBus, TASK_SUBAGENT_EVENT_CHANNEL, {
						id: job.link.jobId,
						event,
					});
					for (const listener of job.listeners) {
						try {
							listener({ type: "event", event });
						} catch (error) {
							logger.warn("Supervisor view listener failed", { error: String(error) });
						}
					}
				}
			}
			if (!job.result && typeof payload.report === "string") {
				// A truncated report is a prefix: the full final text stays in the view.
				if (payload.truncated !== true) {
					if (job.hydrated) job.view.dropRepeatedReport(payload.report);
					else job.pendingReport = payload.report;
				}
				this.#appendTranscript(job, {
					type: "message",
					id: `${job.link.jobId}:result`,
					parentId: null,
					timestamp: new Date(job.link.createdAt).toISOString(),
					message: {
						role: "custom",
						customType: "supervisor-result",
						content: payload.report,
						display: true,
						details: {
							status: job.status,
							exitCode: payload.exit_code,
							truncated: payload.truncated === true,
							name: job.link.displayName,
							machine: job.execution.machine,
							durationMs: job.execution.durationMs,
						},
						timestamp: job.link.createdAt,
					},
				});
			}
			job.result = payload;
		}
	}

	#publish(job: ObservedJob, replay = false): void {
		if (!this.#active(job) || !job.ref) return;
		job.execution.name = job.link.displayName;
		const terminal = job.eventsComplete && job.result !== undefined;
		job.progress.status = !terminal
			? "running"
			: job.status === "done"
				? "completed"
				: job.status === "canceled"
					? "aborted"
					: "failed";
		const execution = { ...job.execution };
		let publishedDuration = job.progress.durationMs;
		if (job.status === "running") {
			const started = execution.startedAt;
			if (typeof started === "number" && Number.isFinite(started)) {
				const live = Math.max(0, Date.now() - started);
				if (live > 0 || (execution.durationMs ?? 0) > 0) {
					execution.durationMs = Math.max(execution.durationMs ?? 0, live);
					publishedDuration = execution.durationMs;
				}
			}
		}
		const base = {
			id: job.link.jobId,
			index: job.link.index,
			agent: "supervisor",
			agentSource: "user" as const,
			description: job.progress.description,
			parentToolCallId: job.link.parentToolCallId,
			detached: true,
			execution,
		};
		if (replay) {
			emitSubagentFrame(this.#host.eventBus, this.#host.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				...base,
				status: "started",
			} satisfies SubagentLifecyclePayload);
		}
		this.#host.registry.updateExternal?.(
			job.link.jobId,
			execution,
			job.progress.status === "aborted" ? "aborted" : terminal ? "idle" : "running",
			job.ref,
		);
		this.#host.registry.setHistory(job.link.jobId, {
			metrics: {
				tokens: job.progress.tokens,
				requests: job.progress.requests,
				tools: job.progress.toolCount,
				cost: job.progress.cost,
				durationMs: execution.durationMs ?? 0,
				durationKind: execution.durationMs === undefined ? "unknown" : job.status === "running" ? "active" : "span",
				contextTokens: job.progress.contextTokens,
			},
		});
		emitSubagentFrame(this.#host.eventBus, this.#host.subagentEventBus, TASK_SUBAGENT_PROGRESS_CHANNEL, {
			...base,
			task: job.link.task,
			progress: {
				...job.progress,
				durationMs: publishedDuration,
				recentTools: [...job.progress.recentTools],
				recentOutput: [...job.progress.recentOutput],
			},
		} satisfies SubagentProgressPayload);
		if (terminal && (replay || !job.terminalPublished)) {
			emitSubagentFrame(this.#host.eventBus, this.#host.subagentEventBus, TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
				...base,
				status: job.progress.status as "completed" | "failed" | "aborted",
			} satisfies SubagentLifecyclePayload);
			job.terminalPublished = true;
		}
	}

	#schedule(job: ObservedJob, delay = POLL_INTERVAL_MS): void {
		if (!this.#active(job)) return;
		clearTimeout(job.timer);
		if (
			job.result &&
			job.eventsComplete &&
			!job.refetchEvents &&
			job.execution.connection === "connected" &&
			(job.consumed || !this.#host.onComplete)
		) {
			void this.#acknowledgeCapture(job);
			return;
		}
		job.timer = setTimeout(() => {
			job.timer = undefined;
			if (job.result && job.eventsComplete) this.#deliver(job);
			if (job.result && job.eventsComplete && !job.refetchEvents) {
				void this.#acknowledgeCapture(job);
				if (job.execution.connection === "disconnected" && !job.refreshing && !job.captureAcknowledged) {
					job.refreshing = true;
					void this.inspect(job.link.jobId, "status")
						.then(() => {
							job.failures = 0;
							job.logGoneFailures = 0;
						})
						.catch(error => {
							job.failures++;
							job.logGoneFailures = 0;
							logger.debug("Supervisor terminal observation disconnected", {
								jobId: job.link.jobId,
								error: String(error),
								failures: job.failures,
							});
						})
						.finally(() => {
							job.refreshing = false;
							if (job.execution.connection === "disconnected") this.#schedule(job, this.#retryDelay(job));
						});
				}
				return;
			}
			void this.#serialize(job, () => this.#poll(job)).catch(error => this.#observationFailed(job, error));
		}, delay);
		job.timer.unref?.();
	}

	/** The poll interval, doubled per failed observation in a row; finished jobs wait longer. */
	#retryDelay(job: ObservedJob): number {
		const cap = job.result || job.status !== "running" ? RETRY_CAP_FINISHED_MS : RETRY_CAP_RUNNING_MS;
		return Math.min(POLL_INTERVAL_MS * 2 ** Math.min(Math.max(job.failures - 1, 0), 16), cap);
	}

	#observationFailed(job: ObservedJob, error: unknown): void {
		if (!this.#active(job)) return;
		job.execution.connection = "disconnected";
		job.failures++;
		job.logGoneFailures = SUPERVISOR_CAPTURE_LOG_GONE_RE.test(errorMessage(error)) ? job.logGoneFailures + 1 : 0;
		this.#publish(job);
		logger.debug("Supervisor observation disconnected", {
			jobId: job.link.jobId,
			error: String(error),
			failures: job.failures,
		});
		if (job.captureLost || job.logGoneFailures < CAPTURE_LOST_FAILURES) {
			this.#schedule(job, this.#retryDelay(job));
			return;
		}
		void this.#serialize(job, () => this.#loseCapture(job, errorMessage(error))).then(
			lost => this.#schedule(job, lost ? 0 : this.#retryDelay(job)),
			failure => {
				if (!this.#active(job)) return;
				logger.debug("Supervisor lost capture not settled", { jobId: job.link.jobId, error: String(failure) });
				this.#schedule(job, this.#retryDelay(job));
			},
		);
	}

	/**
	 * The Supervisor no longer has this job's capture log, so its events can never be read again.
	 * A finished job settles from what the journal holds: one checkpoint marks the capture lost and
	 * its events complete, so neither this process nor a restart reads events again, and the result
	 * comes from `result`, which needs no log. The remote capture is never acknowledged: the capture
	 * error keeps it for whoever can still recover it. A running job keeps retrying with backoff.
	 */
	async #loseCapture(job: ObservedJob, error: string): Promise<boolean> {
		if (!this.#active(job)) return false;
		if (job.captureLost) return true;
		if (!job.result) {
			const status = await this.#call("status", { job_id: job.link.jobId });
			this.#assertIdentity(job.link, status);
			await this.#persist(job, "state", status);
			this.#apply(job, "state", status);
		}
		if (job.status === "running") return false;
		const captureError = `capture log unavailable: ${error}`;
		const checkpoint: SupervisorCheckpoint = {
			fromCursor: job.cursor,
			cursor: job.cursor,
			reset: false,
			transcriptBase: job.transcriptBase,
			lines: job.captureErrors.has(captureError)
				? []
				: [`${JSON.stringify(this.#captureNote(job, captureError))}\n`],
			eventsComplete: true,
			status: job.status,
			execution: { ...job.execution },
			progress: progressState({ ...job.progress, lastIntent: oneLineLabel(`Capture incomplete: ${captureError}`) }),
			captureError,
			captureLost: true,
		};
		const merged = mergePendingCheckpoint(job.pendingCheckpoint, checkpoint, true, Date.now());
		await this.#persist(job, "checkpoint", undefined, merged.checkpoint);
		this.#applyCheckpoint(job, checkpoint);
		job.refetchEvents = false;
		job.replayAfter = undefined;
		job.failures = 0;
		job.logGoneFailures = 0;
		logger.debug("Supervisor capture log is gone; settled from the journal", { jobId: job.link.jobId, error });
		if (!job.result) await this.#settleResult(job);
		this.#publish(job);
		return true;
	}

	/** Final status and result of a job whose events are complete; true once the result is journaled. */
	async #settleResult(job: ObservedJob): Promise<boolean> {
		// Only status exposes the backend's frozen StartTime→EndTime duration.
		const status = await this.#call("status", { job_id: job.link.jobId });
		this.#assertIdentity(job.link, status);
		await this.#persist(job, "state", status);
		this.#apply(job, "state", status);
		const result = await this.#call("result", { job_id: job.link.jobId, max_chars: SUPERVISOR_RESULT_MAX_CHARS });
		this.#assertIdentity(job.link, result);
		if (result.status === "running") return false;
		await this.#persist(job, "result", result);
		this.#apply(job, "result", result);
		return true;
	}

	async #poll(job: ObservedJob): Promise<void> {
		if (job.captureLost) {
			// No log is left to read: status and result settle the job.
			if (!(await this.#settleResult(job))) throw new Error("Supervisor result is not final yet");
			job.failures = 0;
			job.logGoneFailures = 0;
			this.#publish(job);
			this.#schedule(job);
			return;
		}
		const after = job.replayAfter ?? job.cursor;
		const payload = await this.#call("events", { job_id: job.link.jobId, after, limit: 100 });
		this.#assertIdentity(job.link, payload);
		job.failures = 0;
		job.logGoneFailures = 0;
		const received = supervisorEventPage(payload, after);
		const replaying = job.replayAfter !== undefined;
		const draft = job.assembler.clone();
		if (received.reset || (replaying && after === 0)) draft.reset();
		const projected = this.#project(draft, received.events);
		if (replaying && !received.reset) {
			for (const row of received.events) {
				if (row.cursor > job.cursor) break;
				const event = projected.get(row.cursor);
				if (event && event.type !== "model_changed" && event.type !== "thinking_level_changed")
					job.view.apply(event);
			}
			if (received.next_cursor < job.cursor) {
				job.assembler.commit(draft);
				job.replayAfter = received.has_more ? received.next_cursor : undefined;
				this.#publish(job);
				this.#schedule(job, 0);
				return;
			}
		}
		const page =
			replaying && !received.reset
				? { ...received, from_cursor: job.cursor, events: received.events.filter(row => row.cursor > job.cursor) }
				: received;
		const checkpoint = this.#checkpoint(job, page, payload, projected);
		// Durable state that must reach the journal before it is observed.
		const urgent =
			page.reset ||
			checkpoint.status !== job.status ||
			checkpoint.eventsComplete !== job.eventsComplete ||
			(checkpoint.captureError !== undefined && !job.captureErrors.has(checkpoint.captureError)) ||
			(checkpoint.status !== "running" && checkpoint.execution.durationMs !== job.execution.durationMs) ||
			(
				[
					"machine",
					"sessionId",
					"sessionTitle",
					"startedAt",
					"endedAt",
					"model",
					"thinking",
					"fallback",
					"fallbackFrom",
					"agentBackend",
				] as const
			).some(field => checkpoint.execution[field] !== job.execution[field]);
		// Streamed content: coalesced, so a long run does not append one record per poll.
		const dirty = checkpoint.lines.length > 0 || checkpoint.progress.lastIntent !== job.progress.lastIntent;
		if (urgent || dirty || page.next_cursor !== job.cursor) {
			// A reset rebases the transcript; the pending window must chain onto the old one first.
			if (page.reset && job.pendingCheckpoint)
				await this.#persist(job, "checkpoint", undefined, job.pendingCheckpoint.checkpoint);
			const candidate = mergePendingCheckpoint(job.pendingCheckpoint, checkpoint, dirty, Date.now());
			if (urgent || checkpointDue(candidate, Date.now())) {
				await this.#persist(job, "checkpoint", undefined, candidate.checkpoint);
			} else {
				// A cursor-only advance stays in memory until substantive progress or the terminal state.
				job.pendingCheckpoint = candidate;
			}
			this.#applyCheckpoint(job, checkpoint);
		} else {
			// Live elapsed samples are observations, not durable transcript changes.
			job.execution.durationMs = checkpoint.execution.durationMs;
			job.progress.durationMs = checkpoint.progress.durationMs;
			job.execution.connection = "connected";
			if (job.pendingCheckpoint && checkpointDue(job.pendingCheckpoint, Date.now()))
				await this.#persist(job, "checkpoint", undefined, job.pendingCheckpoint.checkpoint);
		}
		// A reconnect can rebuild an open message without moving the cursor. Adopt that
		// draft only after a new checkpoint is stored, so a failed write leaves the prior assembler.
		job.assembler.commit(draft);
		job.replayAfter = undefined;
		let resetView = page.reset || replaying || checkpoint.captureError !== undefined;
		if (!this.#active(job)) return;
		for (const row of page.events) {
			const event = projected.get(row.cursor);
			if (!event) continue;
			emitSubagentFrame(this.#host.eventBus, this.#host.subagentEventBus, TASK_SUBAGENT_EVENT_CHANNEL, {
				id: job.link.jobId,
				event,
			});
			if (event.type === "model_changed" || event.type === "thinking_level_changed") continue;
			job.view.apply(event);
			if (!resetView) {
				for (const listener of job.listeners) {
					try {
						listener({ type: "event", event });
					} catch (error) {
						logger.warn("Supervisor view listener failed", { error: String(error) });
					}
				}
			}
		}
		if (resetView) {
			const snapshot = job.view.snapshot();
			for (const listener of job.listeners) {
				try {
					listener(snapshot);
				} catch (error) {
					logger.warn("Supervisor view listener failed", { error: String(error) });
				}
			}
			resetView = false;
		}
		if (job.eventsComplete && !job.result && (await this.#settleResult(job))) resetView = true;
		job.refetchEvents = false;
		await this.#acknowledgeCapture(job);
		if (resetView) {
			const snapshot = job.view.snapshot();
			for (const listener of job.listeners) {
				try {
					listener(snapshot);
				} catch (error) {
					logger.warn("Supervisor view listener failed", { error: String(error) });
				}
			}
		}
		// Polls carry current state even when no new transcript frame advanced the cursor.
		updateLiveRetry(job.progress, payload);
		this.#publish(job);
		this.#schedule(job, page.has_more ? 0 : POLL_INTERVAL_MS);
	}

	/**
	 * Root-journal evidence that a completion went into a subagent's session. Written before the
	 * handoff so a restart while that subagent's turn runs cannot deliver the result again.
	 */
	async recordOwnerDelivery(id: string): Promise<void> {
		const job = this.#jobs.get(id);
		if (!job || !this.#active(job)) throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		await this.#persist(job, "delivered");
	}

	/**
	 * Revokes {@link recordOwnerDelivery} after the subagent rejected the handoff, before the
	 * result is retried, so a restart redelivers it instead of treating it as delivered.
	 */
	async revokeOwnerDelivery(id: string): Promise<void> {
		const job = this.#jobs.get(id);
		if (!job || !this.#active(job)) throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		await this.#persist(job, "undelivered");
	}

	/**
	 * Delivers a settled result, or holds a wave member's until every member of its wave (same
	 * parent agent and wave name) has settled; the last to settle delivers them all in spawn order,
	 * so they land in the same follow-up. A failed or cancelled member settles like any other.
	 */
	#deliver(job: ObservedJob): void {
		if (!job.result || !job.eventsComplete || job.consumed || job.delivering || !this.#host.onComplete) return;
		const wave = job.link.wave;
		if (wave === undefined || job.accepted || job.link.adopted) {
			this.#send(job);
			return;
		}
		const members = [...this.#jobs.values()].filter(
			member =>
				member.link.wave === wave &&
				member.link.parentAgentId === job.link.parentAgentId &&
				!member.consumed &&
				this.#active(member),
		);
		if (members.some(member => !member.result || !member.eventsComplete)) return;
		for (const member of members) this.#send(member);
	}

	#send(job: ObservedJob): void {
		if (job.consumed || job.delivering) return;
		job.delivering = true;
		const result = { ...job.result };
		// An adopted job's result belongs to the process that dispatched it: consume it silently.
		// A linked secondary parent's result fans out here, so it takes the normal onComplete path.
		const receipt =
			job.accepted || job.link.adopted
				? Promise.resolve()
				: Promise.resolve()
						.then(() => this.#workerReport(job, result))
						.then(workerReport =>
							this.#host.onComplete!({
								link: { ...job.link },
								result,
								progress: {
									...job.progress,
									recentTools: job.progress.recentTools.map(tool => ({ ...tool })),
									recentOutput: [...job.progress.recentOutput],
								},
								execution: { ...job.execution },
								status: job.status,
								...(workerReport ? { workerReport } : {}),
								isPending: () => this.#active(job) && !job.consumed && !job.accepted,
							}),
						);
		void receipt
			.then(async () => {
				if (!this.#active(job)) return;
				job.accepted = true;
				this.#accepted.add(`${this.#scope}:${job.link.jobId}`);
				const identity = `${job.link.rootSessionId}:${job.link.endpointId}:${job.link.jobId}`;
				this.#pendingAcknowledgements.add(identity);
				await this.#persist(job, "consumed");
				job.consumed = true;
				this.#pendingAcknowledgements.delete(identity);
			})
			.catch(error => {
				if (job.accepted)
					logger.warn("Supervisor result acknowledgement is not durable", {
						jobId: job.link.jobId,
						error: String(error),
					});
				else logger.debug("Supervisor result delivery deferred", { jobId: job.link.jobId, error: String(error) });
			})
			.finally(() => {
				job.delivering = false;
				if (!job.consumed) this.#schedule(job);
			});
	}
	#captureIdentity(job: ObservedJob): Record<string, string> | undefined {
		const identity = {
			job_id: job.link.jobId,
			parent_session_id: job.link.parentSessionId,
			root_session_id: job.link.jobRootSessionId ?? job.link.rootSessionId,
			parent_agent_id: job.link.parentAgentId,
			parent_tool_call_id: job.link.parentToolCallId,
			session_id: job.execution.sessionId ?? "",
		};
		if (Object.values(identity).some(value => value.length === 0)) return undefined;
		return identity;
	}

	#ackReady(job: ObservedJob): boolean {
		// ack_capture is owner-only on the Supervisor; a linked session consuming
		// the result never releases the owner's remote capture.
		if (job.link.adopted || job.link.linked) return false;
		if (job.captureAcknowledged || job.refetchEvents || !job.eventsComplete || !job.result) return false;
		if (job.status === "running" || job.result.status === "running") return false;
		if (job.captureErrors.size > 0) return false;
		if (typeof job.result.capture_error === "string" && job.result.capture_error) return false;
		return this.#captureIdentity(job) !== undefined;
	}

	/**
	 * Grant other sessions secondary-parent linkage on an OWNED job. The Supervisor
	 * authenticates with this job's exact ack identity, so only the recorded owning
	 * parent can link. Linked sessions observe, get the result, and may steer/cancel;
	 * ack_capture stays owner-only.
	 */
	async link(
		id: string,
		parents: ReadonlyArray<string | { root_session_id: string; session_id?: string; parent_agent_id?: string }>,
	): Promise<Record<string, unknown>> {
		await this.restore();
		const job = this.#jobs.get(id);
		if (!job || !this.getRef(id) || job.link.adopted || job.link.linked)
			throw new Error(`Supervisor job is not owned by the current session: ${id}`);
		const identity = this.#captureIdentity(job);
		if (!identity) throw new Error(`Supervisor job ${id} has no confirmed child session id to link against`);
		const payload = await this.#call("link", { ...identity, secondary_parents: [...parents] });
		if (payload.job_id !== id) throw new Error("Supervisor link acknowledgement does not match the job");
		return payload;
	}

	#scheduleCaptureAck(job: ObservedJob): void {
		if (!this.#active(job) || job.captureAcknowledged || !this.#ackReady(job)) return;
		clearTimeout(job.ackTimer);
		const delay = CAPTURE_ACK_BACKOFF_MS[Math.min(job.ackAttempt, CAPTURE_ACK_BACKOFF_MS.length - 1)]!;
		job.ackAttempt++;
		job.ackTimer = setTimeout(() => {
			job.ackTimer = undefined;
			void this.#serialize(job, () => this.#acknowledgeCapture(job)).catch(error => {
				logger.debug("Supervisor capture acknowledgement deferred", {
					jobId: job.link.jobId,
					error: String(error),
				});
				this.#scheduleCaptureAck(job);
			});
		}, delay);
		job.ackTimer.unref?.();
	}

	/** Idempotent release of the remote capture after the parent checkpoint and result are durable. */
	async #acknowledgeCapture(job: ObservedJob): Promise<void> {
		if (!this.#active(job) || job.acking || job.ackTimer || !this.#ackReady(job)) return;
		job.acking = true;
		try {
			const identity = this.#captureIdentity(job)!;
			let receipt: Record<string, unknown>;
			try {
				receipt = await this.#call("ack_capture", identity);
			} catch (error) {
				logger.debug("Supervisor capture acknowledgement failed", {
					jobId: job.link.jobId,
					error: String(error),
				});
				this.#scheduleCaptureAck(job);
				return;
			}
			if (!this.#active(job) || job.captureAcknowledged) return;
			const echoed =
				receipt.job_id === identity.job_id &&
				receipt.parent_session_id === identity.parent_session_id &&
				receipt.root_session_id === identity.root_session_id &&
				receipt.parent_agent_id === identity.parent_agent_id &&
				receipt.parent_tool_call_id === identity.parent_tool_call_id &&
				receipt.session_id === identity.session_id &&
				receipt.status === job.status &&
				receipt.status !== "running" &&
				receipt.capture_acknowledged === true;
			if (!echoed) {
				logger.debug("Supervisor capture acknowledgement receipt rejected", { jobId: job.link.jobId });
				this.#scheduleCaptureAck(job);
				return;
			}
			try {
				await this.#persist(job, "capture_acknowledged");
			} catch (error) {
				// Remote ack is idempotent. A crash here retries the same identity after recovery.
				logger.warn("Supervisor capture acknowledgement is not durable", {
					jobId: job.link.jobId,
					error: String(error),
				});
				this.#scheduleCaptureAck(job);
				return;
			}
			job.captureAcknowledged = true;
			job.ackAttempt = 0;
			clearTimeout(job.ackTimer);
			job.ackTimer = undefined;
		} finally {
			job.acking = false;
		}
	}
}
