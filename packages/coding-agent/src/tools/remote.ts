import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { isRecord, prompt } from "@oh-my-pi/pi-utils";
import { supervisorAgentName } from "./agent-name";
import { REMOTE_EVENTS_MAX_CHARS, remoteSummaryLines, workerReportLine } from "./details/remote";
import type { ExternalAgentExecution } from "../registry/agent-hub-types";
import remoteDescription from "../prompts/tools/remote.md" with { type: "text" };
import remoteAgentsDoc from "../prompts/tools/remote-agents.md" with { type: "text" };
import remoteJobsDoc from "../prompts/tools/remote-jobs.md" with { type: "text" };
import remoteSessionsDoc from "../prompts/tools/remote-sessions.md" with { type: "text" };
import type { ToolSession } from ".";
import { snapshotAgentPeer } from "../irc/bus";
import { callSupervisorTool, SUPERVISOR_PROMPT_MARGIN_MS } from "../registry/agent-registry";
import {
	SUPERVISOR_RESULT_MAX_CHARS,
	type SupervisorEndedJob,
	type SupervisorWorkerReport,
} from "../registry/supervisor-jobs";
import { cfgSupervisorMcpUrl, cfgSupervisorRefuseFailedRespawn } from "../config/fork-settings";
import { supervisorCallerToken } from "../registry/supervisor-caller";
import { supervisorCallerModelPolicy } from "../registry/supervisor-caller-policy";
import {
	parseSupervisorMachines,
	recordSupervisorPolicyFindings,
	resolveSupervisorLaunchModel,
	SupervisorLaunchModelError,
	type SupervisorLaunchModel,
	type SupervisorMachine,
	UNLISTED_SUPERVISOR_MACHINE,
} from "../registry/supervisor-launch-model";

const remoteSchema = type({
	/** Supervisor operation */
	op: "'spawn' | 'status' | 'result' | 'cancel' | 'extend' | 'steer' | 'message' | 'schedule' | 'events' | 'jobs' | 'machines' | 'models' | 'list' | 'agent' | 'prompt' | 'sessions' | 'session' | 'link'",
	/** spawn/steer/message/prompt/schedule: the task, input text, or queued prompt */
	"message?": "string",
	/** spawn: display name. An identifier is kept; a phrase is turned into one. Not a job address. */
	"name?": "string",
	/** status/result/cancel/extend/steer/message/schedule/events: exact sub_ job id; agent/prompt: registered agent id from list */
	"to?": "string",
	/** cancel: drop a queued follow-up instead of killing a running job */
	"scheduleId?": "string",
	/** steer/message/prompt: steer interrupts now, aside lands without aborting, follow_up waits for the current turn */
	"mode?": "'steer' | 'aside' | 'follow_up'",
	/** prompt: none returns at once, delivered waits for pickup (default), ack waits for the agent's reply */
	"waitFor?": "'none' | 'delivered' | 'ack'",
	/** prompt: seconds to wait for waitFor (default 10, 120 for a grok-* peer, at most 300) */
	"waitSeconds?": "number",
	/** agent: include the full queued prompt list */
	"includeQueue?": "boolean",
	/** agent: include acknowledged deliveries */
	"includeHistory?": "boolean",
	/** list: restrict registered agent sessions to one machine alias */
	"machineFilter?": "string",
	/** list: explicitly include configured Grok webhook peers; omitted leaves OMP-only discovery */
	"includeGrok?": "boolean",
	/** events: resume the durable log after this sequence number */
	"after?": "number",
	/** jobs: page offset; continue with the returned next_offset */
	"offset?": "number",
	/** events/jobs/list/models/sessions: max rows; session: max messages */
	"limit?": "number",
	/** models: substring of provider, id or selector to list model ids; list/sessions: substring match */
	"query?": "string",
	/** spawn/models/session: exact id from machines; omitted means the default launch target */
	"machine?": "string",
	/** spawn/schedule: working directory, interpreted on the destination; sessions: working-directory substring */
	"cwd?": "string",
	/** spawn: model override, interpreted on the destination */
	"model?": "string",
	/** spawn/schedule: "none" pins the resolved primary, including for a role. Omit to inherit the caller's fallback chain, "chain" for the destination's, or list approved selectors separated by commas. */
	"fallback?": "string",
	/** spawn: reasoning effort */
	"thinking?": "string",
	/** spawn/schedule: time limit with a unit (e.g. 90m, 6h), default 6h; extend: new total limit from the job's start */
	"maxTime?": "string",
	/** extend: time added to the running job's current deadline, with a unit (e.g. 30m, 2h) */
	"add?": "string",
	/** spawn: destination session to resume (on an agent backend machine: the vendor session to message); session: saved conversation to read */
	"sessionId?": "string",
	/** spawn on an agent backend machine (machines shows its kind, e.g. devin): vendor options such as repos, playbook_id, knowledge_ids, secret_ids, secret_env, max_acu_limit, platform */
	"options?": "Record<string, unknown>",
	/** spawn: omp tool names the job may use (omp --tools); the Supervisor's access policy may cap it further */
	"tools?": ["string", "[]"],
	/** spawn: USD budget for the job (omp --max-cost, e.g. "2.50"); omp hosts only */
	"maxCost?": "string",
	/** machines with machine set to an agent backend: list one inventory (sessions, playbooks, knowledge, secrets, snapshots, platform); without it, the backend's modes and inventory kinds */
	"inventory?": "string",
	/** agent: one Grok webhook ask by the request_id its prompt returned */
	"requestId?": "string",
	/** link/spawn: secondary parents — root session ids of sessions that may observe, receive the result, and steer/cancel */
	"parents?": ["string", "[]"],
	/** spawn: wave name; jobs this agent spawns under the same name deliver their results together once the last settles */
	"wave?": "string",
	/** spawn/schedule: client-chosen key (at most 256 bytes) unique per launch; repeating it with the same arguments returns the original job or schedule instead of launching again, and different arguments are refused */
	"idempotencyKey?": "string",
	/** spawn/schedule: opt in to one durable completion callback to parentAgentId (default false) */
	"notifyOnCompletion?": "boolean",
	/** spawn/schedule with notifyOnCompletion: exact registered agent or session id from list (needs the prompt op), or a configured webhook id; never a name */
	"parentAgentId?": "string",
	/** spawn on an omp host: opt in to a checked worker report. The child must end with one standalone JSON object (status, summary, evidence, requestedActions; lean4 adds a checked leanProof on completed); omitted = a plain-text report */
	"workerResult?": "'status' | 'lean4'",
});

/** Result details mirror the op so renderers can label the row. */
export interface RemoteToolDetails {
	op: string;
	jobId?: string;
	name?: string;
	status?: string;
	machine?: string;
	model?: string;
	thinking?: string;
	/** `result`: the first lines of the report; the whole report is in the result text. */
	summary?: string;
	/** Supervisor payload behind the compact result text, minus a `result` report already in that text. */
	payload?: Record<string, unknown>;
	/** `spawn` with `workerResult`, owned `result`: the report checked against that contract. */
	workerReport?: SupervisorWorkerReport;
}

function errorResult(text: string, details: RemoteToolDetails): AgentToolResult<RemoteToolDetails> {
	return { content: [{ type: "text", text }], details, isError: true };
}

/** Flatten an MCP content envelope to text. */
function resultText(result: unknown): string {
	if (!result || typeof result !== "object" || !("content" in result)) return "";
	const blocks = result.content;
	if (!Array.isArray(blocks)) return "";
	return blocks
		.flatMap(block =>
			block && typeof block === "object" && "text" in block && typeof block.text === "string" ? [block.text] : [],
		)
		.join("\n");
}

function parseRecord(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Model-facing result of a Supervisor payload: the compact summary the card
 * shows, without its row caps (`remoteSummaryLines`), instead of the raw JSON.
 * The payload stays machine-readable in `details.payload`. An events page
 * stays raw up to `REMOTE_EVENTS_MAX_CHARS`: its frames are what the caller
 * inspects; a longer page keeps its whole payload in `details.payload` only.
 */
function payloadResult(
	params: typeof remoteSchema.infer,
	details: RemoteToolDetails,
	raw: string | Record<string, unknown>,
): AgentToolResult<RemoteToolDetails> {
	const payload = typeof raw === "string" ? parseRecord(raw) : raw;
	const text = typeof raw === "string" ? raw : JSON.stringify(raw);
	if (!payload) return { content: [{ type: "text", text }], details };
	if (details.op === "events") {
		if (text.length <= REMOTE_EVENTS_MAX_CHARS) return { content: [{ type: "text", text }], details };
		const page = remoteSummaryLines("events", params, details, payload, text, true).join("\n");
		return { content: [{ type: "text", text: page }], details: { ...details, payload } };
	}
	const { report, ...rest } = payload;
	const summary =
		details.op === "result" && typeof report === "string"
			? report
					.split("\n")
					.filter(line => line.trim())
					.slice(0, 6)
					.join("\n")
			: undefined;
	const full: RemoteToolDetails = {
		...details,
		...(summary ? { summary } : {}),
		payload: summary === undefined ? payload : rest,
	};
	const lines = remoteSummaryLines(details.op, params, full, payload, text, true);
	return { content: [{ type: "text", text: lines.join("\n") }], details: full };
}

/** Supervisor `max_time` for spawned and scheduled jobs that don't ask for one. */
const REMOTE_JOB_DEFAULT_MAX_TIME = "6h";

/** A Supervisor duration: an integer with a unit; a bare number is refused. */
const SUPERVISOR_DURATION = /^\d+(ms|s|m|h)$/;

/** How an owned steer/message acknowledgement names its delivery mode. */
const DELIVERY_LABEL = { steer: "steering", aside: "aside", follow_up: "follow-up" } as const;

/** How long a `machines` answer decides launch targets before it is read again. */
const MACHINES_TTL_MS = 60_000;

/** What a spawn that replayed an earlier keyed launch means for its result. */
function replayNext(status: string | undefined, tracked: boolean): string {
	if (!tracked)
		return "No job was launched: idempotencyKey replayed a job launched elsewhere. It is not tracked here, so its result does not arrive as a message; read it with status or result.";
	if (status === "running")
		return "No job was launched: idempotencyKey replayed a job this session already tracks; its result arrives once, as a message.";
	return `No job was launched: idempotencyKey replayed a job that already ended (${status ?? "ended"}); its result is not delivered again, so read it with result.`;
}

/** How a job ended that a spawn may not quietly retry, as the refusal words it. */
const FAILED_ENDINGS: Partial<Record<SupervisorEndedJob["status"], string>> = {
	error: "ended in error",
	canceled: "was canceled",
	timed_out: "timed out",
};

/** The Supervisor `termination_reason` of a job a provider prompt-policy denial ended. */
export const PROVIDER_POLICY_TERMINATION = "provider_policy";

function failedEnding(job: SupervisorEndedJob): string | undefined {
	if (job.terminationReason === PROVIDER_POLICY_TERMINATION) return "was refused under its provider's usage policy";
	return FAILED_ENDINGS[job.status];
}

/**
 * The newest job in `ended` that `spawn` repeats (same requested name, destination session or task)
 * and that ended in error, canceled or timed out at or after `since`, the session's latest request.
 * A failure from before that request is the user's to have seen: a spawn after it may be the retry
 * they asked for. With no request (`since` undefined), every failure counts. With `policyOnly`,
 * only a job a provider prompt-policy denial ended counts: resending that assignment asks the
 * provider again, so it is refused even where other failed respawns are allowed.
 *
 * A job that never reported a session never started its task: the Supervisor
 * could not even launch OMP (missing host binary, dead ssh). Retrying it
 * repeats no work, so it is not the quiet retry this refusal exists for, and
 * blocking it strands the user in a loop of infrastructure failures they
 * cannot act on. A policy denial proves the task reached the provider.
 */
export function repeatedFailedJob(
	ended: readonly SupervisorEndedJob[],
	spawn: { name?: string; sessionId?: string; task: string },
	since: number | undefined,
	policyOnly = false,
): SupervisorEndedJob | undefined {
	for (let i = ended.length - 1; i >= 0; i--) {
		const job = ended[i];
		const policyDenied = job.terminationReason === PROVIDER_POLICY_TERMINATION;
		if (policyOnly ? !policyDenied : !failedEnding(job)) continue;
		if (!job.sessionId && !policyDenied) continue;
		// A job with no reported end ended after it was created.
		if (since !== undefined && (job.endedAt ?? job.createdAt) < since) continue;
		if (
			(spawn.name !== undefined && spawn.name === job.displayName) ||
			(spawn.sessionId !== undefined && spawn.sessionId === job.sessionId) ||
			spawn.task === job.task.trim()
		)
			return job;
	}
	return undefined;
}

/**
 * Discover configured launch targets and control Supervisor-owned agents.
 *
 * A spawn routes through {@link SupervisorJobs.start} so the job is adopted as
 * a tracked child of this session: it is registered as an external agent, is
 * surfaced by `wait`/job snapshots, and delivers its result through the
 * session's yield queue. Inspection of an unowned job stays read-only and never
 * adopts it.
 */
export class RemoteTool implements AgentTool<typeof remoteSchema, RemoteToolDetails> {
	readonly name = "remote";
	readonly label = "Remote";
	readonly summary = "Discover Supervisor hosts and control remote agent jobs";
	get description(): string {
		// The menu stays out of this description: the task tool carries it once
		// for the session, and `model` here takes the same selectors.
		return prompt.render(remoteDescription, { endTurn: this.#endTurn });
	}
	readonly parameters = remoteSchema;
	readonly strict = true;
	readonly approval = "read";
	readonly intent = "optional";
	/**
	 * The top-level interactive session, whose next turn a delivered result
	 * starts. Any other caller (a subagent, a print or RPC run) ends its run
	 * with its turn, so it blocks on `wait` instead.
	 */
	readonly #endTurn: boolean;
	/** The Supervisor's launch targets, refreshed at most once a minute per endpoint. */
	#machines?: { url: string; at: number; byId: Map<string, SupervisorMachine>; defaultId?: string };

	constructor(private readonly session: ToolSession) {
		this.#endTurn = session.tuiTranscript === true;
	}

	/** `help://remote/<topic>` holds the per-op field reference the description only names. */
	docTopics(): Record<string, string> {
		return { jobs: remoteJobsDoc, agents: remoteAgentsDoc, sessions: remoteSessionsDoc };
	}

	/**
	 * Live execution of a job this session tracks. The spawn receipt only carries
	 * the requested selector (`@default`); the worker resolves the model after it
	 * starts, so the spawn card reads it from here once it is known.
	 */
	readonly resolveSupervisorExecution = (jobId: string): ExternalAgentExecution | undefined =>
		this.session.getSupervisorJobs?.()?.getRef(jobId)?.execution;

	/** Only offer the tool when a Supervisor endpoint is configured. */
	static createIf(session: ToolSession): RemoteTool | null {
		return cfgSupervisorMcpUrl.get(session.settings)?.trim() ? new RemoteTool(session) : null;
	}

	async execute(
		toolCallId: string,
		params: typeof remoteSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<RemoteToolDetails>> {
		const url = cfgSupervisorMcpUrl.get(this.session.settings)?.trim() ?? "";
		if (!url)
			return errorResult("Supervisor is not configured; no local substitute was launched.", { op: params.op });
		if (params.workerResult && params.op !== "spawn")
			return errorResult(
				`workerResult applies to spawn only; ${params.op} was not sent. A continued job keeps the contract its spawn chose.`,
				{ op: params.op },
			);

		if (params.op === "machines") {
			const args: Record<string, unknown> = {};
			if (params.machine) args.machine = params.machine;
			if (params.inventory) args.inventory = params.inventory;
			if (params.query) args.query = params.query;
			if (params.limit !== undefined) args.limit = params.limit;
			return this.#call(url, "machines", args, params, signal);
		}
		if (params.op === "models") {
			const args: Record<string, unknown> = {};
			if (params.machine) args.machine = params.machine;
			if (params.query) args.query = params.query;
			if (params.limit !== undefined) args.limit = params.limit;
			return this.#call(url, "models", args, params, signal);
		}
		if (params.op === "jobs") {
			const args: Record<string, unknown> = {};
			if (params.limit !== undefined) args.limit = params.limit;
			if (params.offset !== undefined) args.offset = params.offset;
			return this.#call(url, "jobs", args, params, signal);
		}
		if (params.op === "sessions") {
			const args: Record<string, unknown> = {};
			if (params.query) args.query = params.query;
			if (params.cwd) args.cwd = params.cwd;
			if (params.limit !== undefined) args.limit = params.limit;
			return this.#call(url, "sessions", args, params, signal);
		}
		if (params.op === "session") {
			const sessionId = params.sessionId?.trim();
			if (!sessionId)
				return errorResult("session requires the saved conversation id in sessionId.", { op: params.op });
			// Same 8000-character read cap the Supervisor applies to a result report.
			const args: Record<string, unknown> = { session_id: sessionId, max_chars: SUPERVISOR_RESULT_MAX_CHARS };
			if (params.machine) args.machine = params.machine;
			if (params.limit !== undefined) args.max_messages = params.limit;
			return this.#call(url, "session", args, params, signal);
		}

		const jobs = this.session.getSupervisorJobs?.();
		if (params.op === "spawn") {
			const task = params.message?.trim();
			if (!task) return errorResult("spawn requires the task in message.", { op: params.op });
			const parentSessionId = this.session.getSessionId?.();
			const parentAgentId = this.session.getAgentId?.();
			if (!jobs || !parentSessionId || !parentAgentId) {
				return errorResult(
					"Supervisor spawn requires a live parent session with durable child tracking; no job was launched.",
					{ op: params.op },
				);
			}
			const name = supervisorAgentName({ requested: params.name, task });
			const settings = this.session.settings;
			// A project or subagent layer may turn the refusal on, never off. A provider
			// policy denial is refused either way: the same assignment asks the provider again.
			const refuseAnyFailure =
				cfgSupervisorRefuseFailedRespawn.get(settings) ||
				cfgSupervisorRefuseFailedRespawn.get(settings.grantAuthority?.() ?? settings);
			await jobs.restore();
			const repeated = repeatedFailedJob(
				jobs.ended(parentAgentId),
				{ name: params.name ? name : undefined, sessionId: params.sessionId, task },
				this.session.getLastRequestAt?.(),
				!refuseAnyFailure,
			);
			if (repeated) {
				const label = repeated.displayName ? `${repeated.displayName} (${repeated.jobId})` : repeated.jobId;
				return errorResult(
					`Refused: this spawn repeats job ${label}, which ${failedEnding(repeated)} after the user's last message. No job was launched. Report that outcome to the user; spawn it again only once they ask.`,
					{ op: params.op },
				);
			}
			const args: Record<string, unknown> = {
				prompt: task,
				steerable: true,
				max_time: params.maxTime ?? REMOTE_JOB_DEFAULT_MAX_TIME,
			};
			if (params.name) args.name = params.name;
			if (params.machine) args.machine = params.machine;
			if (params.cwd) args.cwd = params.cwd;
			const machine = await this.#machine(url, params.machine, signal);
			if (params.workerResult && machine.destination.kind === "vendor")
				return errorResult(
					`workerResult needs an omp host; ${params.machine ?? "the launch target"} is an agent backend whose report is not the worker's own final message. No job was launched.`,
					{ op: params.op },
				);
			let launch: SupervisorLaunchModel;
			try {
				launch = await resolveSupervisorLaunchModel(this.session, machine.destination, {
					model: params.model,
					// Resuming a destination session keeps that session's model unless one is named.
					defaultModel: !params.sessionId,
					thinking: params.thinking,
					fallback: params.fallback,
				});
			} catch (error) {
				if (!(error instanceof SupervisorLaunchModelError)) throw error;
				return errorResult(`${error.message} No job was launched.`, { op: params.op });
			}
			if (launch.model) args.model = launch.model;
			if (launch.thinking) args.thinking = launch.thinking;
			if (launch.fallback) args.fallback = launch.fallback;
			if (params.sessionId) args.session_id = params.sessionId;
			if (params.parents?.length) args.secondary_parents = params.parents;
			if (params.options) args.options = params.options;
			if (params.tools) args.tools = params.tools;
			if (params.maxCost?.trim()) args.max_cost = params.maxCost.trim();
			const callerModelPolicy = supervisorCallerModelPolicy(this.session.settings, this.session.modelRegistry);
			if (callerModelPolicy) args.caller_model_policy = callerModelPolicy;
			const wave = params.wave?.trim();
			if (wave) args.wave = wave;
			const durable = await this.#durableOptions(url, "run", params, signal);
			if (typeof durable === "string") return errorResult(`${durable} No job was launched.`, { op: params.op });
			Object.assign(args, durable);
			try {
				const receipt = await jobs.start(
					{ parentSessionId, parentAgentId, parentToolCallId: toolCallId },
					args,
					signal,
					undefined,
					params.workerResult,
				);
				const jobId = typeof receipt.job_id === "string" ? receipt.job_id : undefined;
				const text = (key: string): string | undefined =>
					typeof receipt[key] === "string" && receipt[key] ? (receipt[key] as string) : undefined;
				const reports = [...launch.reports];
				if (machine.destination.kind === "vendor" && Array.isArray(receipt.policy_violations)) {
					// Only the Supervisor knows a vendor agent's model; its caller-policy report is ours to log.
					const findings = receipt.policy_violations.filter(
						(entry): entry is string => typeof entry === "string" && entry.startsWith("caller report: "),
					);
					recordSupervisorPolicyFindings(
						this.session.settings,
						params.machine,
						launch.model,
						findings,
						"reported",
					);
					reports.push(...findings);
				}
				const spawned = payloadResult(
					params,
					{
						op: params.op,
						...(jobId ? { jobId } : {}),
						name,
						status: text("status"),
						machine: text("machine") ?? params.machine,
						model: text("model_resolved"),
						thinking: text("thinking"),
					},
					receipt,
				);
				const summary = spawned.content.find(block => block.type === "text")?.text ?? "";
				const arrives = wave
					? `Its result arrives with the rest of wave \`${wave}\`, as one message once the last of them settles`
					: "Its result arrives as a message";
				const tracked = jobId !== undefined && (receipt.idempotent_replay !== true || jobs.tracks(jobId));
				const next =
					receipt.idempotent_replay === true
						? replayNext(text("status"), tracked)
						: this.#endTurn
							? `${arrives} on its own: end your turn once nothing else is left.`
							: `${arrives}; once nothing else is left, call \`wait\` instead of polling.`;
				const contract = !params.workerResult
					? ""
					: tracked
						? `\nIts final report is checked against workerResult ${params.workerResult} first and arrives labeled as the worker's own status, separate from the job's run status.`
						: "\nThis session does not track it, so its report is not checked as a worker report here.";
				const policy = reports.length > 0 ? `\nModel policy (report mode): ${reports.join("; ")}` : "";
				return { ...spawned, content: [{ type: "text", text: `${summary}${policy}${contract}\n${next}` }] };
			} catch (error) {
				const message = String(error);
				// The Supervisor's wording for a caller-policy refusal of a vendor agent's model.
				if (machine.destination.kind === "vendor" && message.includes("refused by the caller's modelPolicy"))
					recordSupervisorPolicyFindings(
						this.session.settings,
						params.machine,
						launch.model,
						[message],
						"refused",
					);
				return errorResult(`Supervisor run failed: ${message}. Inspect the roster before retrying a spawn.`, {
					op: params.op,
				});
			}
		}

		// Roster and durable-log reads are not job-scoped, so they resolve before
		// the sub_ id check below.
		if (params.op === "list") {
			const args: Record<string, unknown> = {};
			if (params.machineFilter) args.machine = params.machineFilter;
			if (params.limit !== undefined) args.limit = params.limit;
			if (params.query) args.query = params.query;
			if (params.includeGrok === true) args.include_grok = true;
			return this.#call(url, "agents", args, params, signal);
		}

		// Registered agents are live sessions that enrolled themselves (TTY, Mac,
		// other hosts); `list` returns their ids. They are not jobs of this session.
		if (params.op === "agent" || params.op === "prompt") {
			const agentId = params.to?.trim();
			if (!agentId) return errorResult(`${params.op} requires the agent id from list in to.`, { op: params.op });
			if (params.op === "agent") {
				const args: Record<string, unknown> = { agent_id: agentId };
				if (params.includeQueue === true) args.include_queue = true;
				if (params.includeHistory === true) args.include_history = true;
				if (params.requestId) args.request_id = params.requestId;
				return this.#call(url, "agent", args, params, signal);
			}
			// Supervisor would write a job id straight to its pipe, bypassing the owned-job guards.
			if (agentId.startsWith("sub_"))
				return errorResult("prompt addresses registered agents; use steer or message for a sub_ job.", {
					op: params.op,
				});
			const text = params.message?.trim();
			if (!text) return errorResult("prompt requires the prompt text in message.", { op: params.op });
			const from = this.session.getAgentId?.();
			if (!from) return errorResult("prompt requires a live caller identity.", { op: params.op });
			const senderSessionId = this.session.getSessionId?.();
			const args: Record<string, unknown> = {
				agent_id: agentId,
				text,
				// The same non-aborting default as `write agent://<id>` to a peer.
				mode: params.mode ?? "aside",
				from,
				source: { kind: "agent", from, ...snapshotAgentPeer(this.session.agentRegistry?.get(from)) },
				// Supervisor refuses a target that resolves to the caller's own session.
				...(senderSessionId ? { sender_session_id: senderSessionId } : {}),
			};
			if (params.waitFor) args.wait_for = params.waitFor;
			// Send the wait Supervisor will actually use, so the client deadline outlasts it:
			// a webhook peer waits 120 s by default (also for 0), an OMP agent 10 s, both capped at 5 min.
			const grok = agentId.startsWith("grok-");
			const asked = params.waitSeconds;
			args.wait_seconds =
				params.waitFor === "none" ? 0 : Math.min(300, grok ? (asked && asked > 0 ? asked : 120) : (asked ?? 10));
			return this.#call(url, "prompt", args, params, signal);
		}

		const jobId = params.to?.trim();
		if (!jobId?.startsWith("sub_")) {
			// `cancel` also drops a queued follow-up, which is addressed by its
			// schedule id rather than a job id.
			if (params.op === "cancel" && params.scheduleId) {
				return this.#call(url, "cancel", { schedule_id: params.scheduleId }, params, signal);
			}
			return errorResult("Remote job operations require an exact sub_ job id in to.", { op: params.op });
		}

		// Owned steering uses the same live-pipe and persistence guards as the worker view.
		// Explicit unowned operations retain their existing raw Supervisor authorization.
		// `message` is the Supervisor's alias of `steer`.
		if (params.op === "steer" || params.op === "message") {
			const text = params.message?.trim();
			if (!text)
				return errorResult(`${params.op} requires the text to deliver in message.`, { op: params.op, jobId });
			const from = this.session.getAgentId?.();
			if (!from) return errorResult(`${params.op} requires a live caller identity.`, { op: params.op, jobId });
			const source = { kind: "agent" as const, from, ...snapshotAgentPeer(this.session.agentRegistry?.get(from)) };
			const mode = params.mode ?? "steer";
			const ref = jobs?.getRef(jobId);
			if (jobs && ref && ref.status !== "running") {
				// A finished job continues as a new tracked job on its session when its machine can resume.
				const machineId = ref.execution?.machine;
				const machine = await this.#machine(url, machineId, signal);
				if (!machine.resume)
					return errorResult(
						`${jobId} has ended and ${machineId ?? "its machine"} cannot continue a finished job; spawn a new job instead.`,
						{ op: params.op, jobId },
					);
				try {
					const continued = await jobs.resume(jobId, text);
					return {
						content: [
							{
								type: "text",
								text: `${jobId} had ended, so the message continued it as ${continued} on the same session. ${this.#endTurn ? "Its result arrives as a message on its own." : "Its result arrives as a message; call `wait` once nothing else is left."}`,
							},
						],
						details: { op: params.op, jobId: continued },
					};
				} catch (error) {
					return errorResult(`Supervisor ${params.op} failed: ${String(error)}`, { op: params.op, jobId });
				}
			}
			if (jobs && ref) {
				try {
					await jobs.prompt(jobId, text, mode === "follow_up" ? "followUp" : mode, { signal, source });
					return {
						content: [
							{ type: "text", text: `Supervisor acknowledged ${DELIVERY_LABEL[mode]} delivery to ${jobId}.` },
						],
						details: { op: params.op, jobId },
					};
				} catch (error) {
					return errorResult(`Supervisor ${params.op} failed: ${String(error)}`, { op: params.op, jobId });
				}
			}
			const callerIdentity = this.#callerIdentity();
			const args: Record<string, unknown> = { job_id: jobId, text, source, ...callerIdentity };
			if (params.mode) args.mode = params.mode;
			return this.#call(url, params.op, args, params, signal, jobId);
		}
		if (params.op === "link") {
			// Only the owning parent can link; the owner must be tracking the job here.
			const parents = params.parents ?? [];
			if (!parents.length)
				return errorResult("link requires at least one session id in parents.", { op: params.op, jobId });
			if (!jobs?.getRef(jobId))
				return errorResult("link requires an owned, tracked job in this session.", {
					op: params.op,
					jobId,
				});
			try {
				const result = await jobs.link(jobId, parents);
				return payloadResult(params, { op: params.op, jobId }, result);
			} catch (error) {
				return errorResult(`Supervisor link failed: ${String(error)}`, { op: params.op, jobId });
			}
		}
		if (params.op === "schedule") {
			// Scheduling is a separately queued future job, not live follow-up or owned resume.
			const queued = params.message?.trim();
			if (!queued) return errorResult("schedule requires the queued prompt in message.", { op: params.op, jobId });
			const args: Record<string, unknown> = {
				job_id: jobId,
				prompt: queued,
				steerable: true,
				max_time: params.maxTime ?? REMOTE_JOB_DEFAULT_MAX_TIME,
			};
			if (params.model?.trim() || params.fallback?.trim()) {
				// A named model resolves like a spawn's, on the target job's machine.
				const machine = await this.#machine(url, jobs?.getRef(jobId)?.execution?.machine, signal);
				try {
					const launch = await resolveSupervisorLaunchModel(this.session, machine.destination, {
						model: params.model,
						thinking: params.thinking,
						fallback: params.fallback,
						defaultModel: false,
					});
					if (launch.model) args.model = launch.model;
					if (launch.thinking) args.thinking = launch.thinking;
					if (launch.fallback) args.fallback = launch.fallback;
				} catch (error) {
					if (!(error instanceof SupervisorLaunchModelError)) throw error;
					return errorResult(`${error.message} Nothing was scheduled.`, { op: params.op, jobId });
				}
			} else if (params.thinking) {
				// Omitted, the queued job inherits the target's model at this effort.
				args.thinking = params.thinking;
			}
			if (params.cwd) args.cwd = params.cwd;
			const callerModelPolicy = supervisorCallerModelPolicy(this.session.settings, this.session.modelRegistry);
			if (callerModelPolicy) args.caller_model_policy = callerModelPolicy;
			const durable = await this.#durableOptions(url, "schedule", params, signal);
			if (typeof durable === "string")
				return errorResult(`${durable} Nothing was scheduled.`, { op: params.op, jobId });
			Object.assign(args, durable);
			return this.#call(url, "schedule", args, params, signal, jobId);
		}
		if (params.op === "events") {
			const args: Record<string, unknown> = { job_id: jobId };
			if (params.after !== undefined) args.after = params.after;
			if (params.limit !== undefined) args.limit = params.limit;
			return this.#call(url, "events", args, params, signal, jobId);
		}
		if (params.op === "extend") {
			const maxTime = params.maxTime?.trim();
			const add = params.add?.trim();
			const details = { op: params.op, jobId };
			if (!maxTime === !add)
				return errorResult(
					"extend takes exactly one of maxTime (new total limit from the job's start) or add (time added to the current deadline).",
					details,
				);
			const [field, value] = maxTime ? (["maxTime", maxTime] as const) : (["add", add as string] as const);
			if (!SUPERVISOR_DURATION.test(value))
				return errorResult(
					`extend ${field} must be an integer with ms, s, m or h (e.g. 30m, 2h), not "${value}".`,
					details,
				);
			const args = {
				job_id: jobId,
				...(maxTime ? { max_time: maxTime } : { add }),
				...this.#callerIdentity(),
			};
			return this.#call(url, "extend", args, params, signal, jobId);
		}

		// An owned job reconciles through the same projection the UI controls use,
		// so status/result/cancel keep the tracked child's state consistent.
		if (jobs?.getRef(jobId)) {
			try {
				const result = await jobs.inspect(jobId, params.op, signal);
				const workerReport = params.op === "result" ? await jobs.workerReport(jobId, result, signal) : undefined;
				const shown = payloadResult(params, { op: params.op, jobId }, result);
				if (!workerReport) return shown;
				const text = shown.content.find(block => block.type === "text")?.text ?? "";
				return {
					...shown,
					content: [{ type: "text", text: `${workerReportLine(workerReport)}\n${text}` }],
					details: { op: params.op, jobId, ...shown.details, workerReport },
				};
			} catch (error) {
				return errorResult(`Supervisor ${params.op} failed: ${String(error)}`, { op: params.op, jobId });
			}
		}

		// Explicit inspection of an unowned job does not adopt it into this session.
		// Only cancel reaches here among control ops; it proves the caller belongs
		// to the job's parent set when claiming a linked (secondary-parent) tie.
		const isControl = params.op === "cancel";
		const response = await callSupervisorTool(
			this.session.fetch ?? fetch,
			url,
			params.op,
			{
				job_id: jobId,
				...(params.op === "result" ? { max_chars: SUPERVISOR_RESULT_MAX_CHARS } : {}),
				// Control ops prove the caller belongs to the job's parent set when it
				// claims a linked (secondary-parent) relationship.
				...(isControl ? this.#callerIdentity() : {}),
			},
			{ signal, timeoutMs: 30_000, callerToken: supervisorCallerToken(this.session.settings) },
		);
		if (!response.ok)
			return errorResult(`Supervisor ${params.op} failed: ${response.error ?? "unknown error"}.`, {
				op: params.op,
				jobId,
			});
		const text = resultText(response.result);
		if (!text) return errorResult("Supervisor returned no result.", { op: params.op, jobId });
		return payloadResult(params, { op: params.op, jobId }, text);
	}
	/** Runtime-owned caller identity proving this session belongs to a job's parent set. */
	#callerIdentity(): Record<string, string> {
		const sessionId = this.session.getSessionId?.();
		return sessionId ? { caller_root_session_id: sessionId, caller_session_id: sessionId } : {};
	}
	/**
	 * Launch arguments for `idempotencyKey` and completion notification, checked against the
	 * Supervisor's `capabilities`. A hub that does not report support for a requested option is
	 * refused (a string reason): an older hub ignores unknown arguments, so sending them would
	 * silently launch unkeyed or without the callback. The notification target never replaces
	 * the spawn's own `parent_agent_id` lineage.
	 */
	async #durableOptions(
		url: string,
		op: "run" | "schedule",
		params: typeof remoteSchema.infer,
		signal?: AbortSignal,
	): Promise<Record<string, unknown> | string> {
		const key = params.idempotencyKey;
		const notify = params.notifyOnCompletion === true;
		const target = params.parentAgentId?.trim();
		if (key !== undefined && !key.trim()) return "idempotencyKey must not be blank.";
		if (target && !notify) return "parentAgentId names a completion target; it needs notifyOnCompletion: true.";
		if (notify && !target)
			return "notifyOnCompletion needs parentAgentId: an exact registered agent or session id from list, or a configured webhook id.";
		if (key === undefined && !notify) return {};
		const capabilities = await this.#readCapabilities(url, signal);
		if (typeof capabilities === "string")
			return `This Supervisor did not report its capabilities (${capabilities}), so ${key !== undefined ? "idempotencyKey" : "notifyOnCompletion"} cannot be honored.`;
		const operation = isRecord(capabilities.operations) ? capabilities.operations[op] : undefined;
		if (
			capabilities.protocolVersion !== 1 ||
			!isRecord(operation) ||
			operation.allowed !== true ||
			operation.ready !== true
		)
			return `This Supervisor did not confirm that ${op} is available to this caller.`;
		const out: Record<string, unknown> = {};
		if (key !== undefined) {
			if (operation.idempotency_key !== true)
				return `This Supervisor does not support idempotencyKey on ${op === "run" ? "spawn" : "schedule"}.`;
			out.idempotency_key = key;
		}
		if (notify) {
			const completion = isRecord(capabilities.completion) ? capabilities.completion : undefined;
			if (completion?.notify_on_completion !== true)
				return "This Supervisor does not offer completion notifications.";
			if (completion.completion_target === true) out.completion_target = target;
			// The original API names a follow-up's target in its parent_agent_id, which a schedule
			// does not otherwise send; a spawn's parent_agent_id is this session's lineage.
			else if (op === "schedule") out.parent_agent_id = target;
			else
				return "This Supervisor can only notify a spawn's own parent, which is this session's lineage, not parentAgentId.";
			out.notify_on_completion = true;
		}
		return out;
	}

	/** Probe each durable launch: caller permissions and even the hub version can change at the same URL. */
	async #readCapabilities(url: string, signal?: AbortSignal): Promise<Record<string, unknown> | string> {
		const response = await callSupervisorTool(
			this.session.fetch ?? fetch,
			url,
			"capabilities",
			{},
			{ signal, timeoutMs: 30_000, callerToken: supervisorCallerToken(this.session.settings) },
		);
		if (!response.ok) return response.error ?? "unknown error";
		const value = parseRecord(resultText(response.result));
		if (!value) return "unreadable report";
		return value;
	}

	/**
	 * The launch target `machine` names (omitted: the Supervisor's default), from `machines`. A
	 * target the list lacks, or a list that could not be read, is taken as an omp host: the
	 * Supervisor still checks the launch against the destination's own policy.
	 */
	async #machine(url: string, machine: string | undefined, signal?: AbortSignal): Promise<SupervisorMachine> {
		const now = Date.now();
		if (!this.#machines || this.#machines.url !== url || now - this.#machines.at > MACHINES_TTL_MS) {
			const response = await callSupervisorTool(
				this.session.fetch ?? fetch,
				url,
				"machines",
				{},
				{ signal, timeoutMs: 30_000, callerToken: supervisorCallerToken(this.session.settings) },
			);
			if (!response.ok) return UNLISTED_SUPERVISOR_MACHINE;
			this.#machines = { url, at: now, ...parseSupervisorMachines(parseRecord(resultText(response.result))) };
		}
		const id = machine?.trim() || this.#machines.defaultId;
		return (id ? this.#machines.byId.get(id) : undefined) ?? UNLISTED_SUPERVISOR_MACHINE;
	}
	/** Direct Supervisor call for ops with no owned-job projection. */
	async #call(
		url: string,
		name: string,
		args: Record<string, unknown>,
		params: typeof remoteSchema.infer,
		signal?: AbortSignal,
		jobId?: string,
	): Promise<AgentToolResult<RemoteToolDetails>> {
		const details: RemoteToolDetails = { op: params.op, ...(jobId ? { jobId } : {}) };
		// A remote host's model inventory runs omp there over SSH: allow it longer.
		// A prompt waits server-side up to wait_seconds, after a webhook POST of up to 30 s.
		const waitMs = typeof args.wait_seconds === "number" ? args.wait_seconds * 1000 : 0;
		const response = await callSupervisorTool(this.session.fetch ?? fetch, url, name, args, {
			signal,
			timeoutMs: name === "models" ? 120_000 : SUPERVISOR_PROMPT_MARGIN_MS + waitMs,
			callerToken: supervisorCallerToken(this.session.settings),
		});
		if (!response.ok) return errorResult(`Supervisor ${name} failed: ${response.error ?? "unknown error"}.`, details);
		const text = resultText(response.result);
		if (!text) return errorResult("Supervisor returned no result.", details);
		return payloadResult(params, details, text);
	}
}
