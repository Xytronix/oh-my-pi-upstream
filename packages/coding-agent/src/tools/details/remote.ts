import { formatDuration, isRecord } from "@oh-my-pi/pi-utils";
import { activeSupervisorRetry } from "../../registry/supervisor-events";
import { oneLineLabel } from "../../task/task-details";
import type { SupervisorWorkerReport } from "../../registry/supervisor-jobs";

export interface RemoteRenderArgs {
	op?: string;
	message?: string;
	to?: string;
	name?: string;
	model?: string;
	thinking?: string;
	machine?: string;
	scheduleId?: string;
	sessionId?: string;
}

/** Result details of the `remote` tool; the shape `RemoteToolDetails` produces. */
export interface RemoteRenderDetails {
	op?: string;
	jobId?: string;
	name?: string;
	status?: string;
	machine?: string;
	model?: string;
	thinking?: string;
	/** `result`: the head of the report; the full report is in the result text. */
	summary?: string;
	/** Supervisor payload behind the summary text; results recorded before it carried the payload as their JSON text. */
	payload?: Record<string, unknown>;
}

/**
 * The labeled line above a checked job's report. A worker status is the worker's own account,
 * never the job's run status, and authorizes nothing: no retry, permission or action follows from it.
 */
export function workerReportLine(report: SupervisorWorkerReport): string {
	const label = `Worker report (workerResult ${report.mode})`;
	if (report.state === "valid")
		return `${label}: valid${report.value.leanProof ? ", Lean proof checked" : ""} · worker status ${report.value.status}. The worker's own account below, separate from the job's run status; it grants nothing and starts no retry.`;
	if (report.state === "invalid")
		return `${label}: invalid · ${report.error}. The text below is unvalidated; this job reported no worker status.`;
	return `${label}: none · ${report.reason}.`;
}

/** A trimmed, non-empty string field of a payload record. */
export function field(value: unknown, key: string): string | undefined {
	if (!isRecord(value)) return undefined;
	const item = value[key];
	return typeof item === "string" && item.trim() ? item.trim() : undefined;
}

/**
 * What a Supervisor job asked for against what ran, from its status/result payload, as
 * `key value` facts: `requested @smol low`, `fallback from factory-droid/claude-haiku-5-5:low (reason)`,
 * `models_used a, b`. The ran model and effort are the payload's `model_resolved`/`thinking`.
 */
export function supervisorModelFacts(payload: Record<string, unknown> | undefined): string[] {
	const ran = field(payload, "model_resolved");
	const requested = [field(payload, "model_requested"), field(payload, "thinking_requested")].filter(Boolean);
	const facts = requested.length > 0 ? [`requested ${requested.join(" ")}`] : [];
	if (payload?.fallback === true) {
		const from = field(payload, "fallback_from");
		const reason = field(payload, "fallback_reason");
		facts.push(`fallback${from ? ` from ${from}` : ""}${reason ? ` (${oneLineLabel(reason, 200)})` : ""}`);
	}
	const used = Array.isArray(payload?.models_used)
		? payload.models_used.filter((model): model is string => typeof model === "string" && model !== "")
		: [];
	if (used.length > 1 || (used.length === 1 && used[0] !== ran)) facts.push(`models_used ${used.join(", ")}`);
	return facts;
}

/** Epoch ms of a Supervisor RFC 3339 timestamp; Go's zero time and garbage are unknown. */
function wireTime(value: unknown): number | undefined {
	if (typeof value !== "string") return undefined;
	const ms = Date.parse(value);
	return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Actual run time of a job payload: the backend's `elapsed_s` (already frozen at end),
 * else its start/end boundaries. Never derived from a callback wait or receipt time.
 */
function payloadRuntime(payload: Record<string, unknown>, status: string | undefined): string | undefined {
	const elapsed = payload.elapsed_s;
	if (typeof elapsed === "number" && Number.isFinite(elapsed) && elapsed >= 0) {
		return `${status === "running" ? "elapsed" : "ran"} ${formatDuration(elapsed * 1000)}`;
	}
	const start = wireTime(payload.start_time);
	if (start === undefined) return undefined;
	const end = wireTime(payload.end_time);
	if (end !== undefined && end >= start) return `ran ${formatDuration(end - start)}`;
	return status === "running" ? `elapsed ${formatDuration(Math.max(0, Date.now() - start))}` : undefined;
}

/** Observed model only: a `@selector` is a request, never shown as the running model. */
function observedModel(...candidates: Array<string | undefined>): string | undefined {
	const model = candidates.find(candidate => candidate && !candidate.startsWith("@"));
	return model ? model.slice(model.lastIndexOf("/") + 1) : undefined;
}

/** `Name (id) — session title`: the id stays visible beside any readable label, and appears once. */
function identityLabel(name: string | undefined, id: string | undefined, sessionTitle: string | undefined): string {
	const label = oneLineLabel(name || id || "job", 80);
	const address = name && id && id !== name ? ` (${oneLineLabel(id, 80)})` : "";
	const title =
		sessionTitle && sessionTitle !== name && sessionTitle !== id ? ` — ${oneLineLabel(sessionTitle, 80)}` : "";
	return `${label}${address}${title}`;
}

function jobLine(payload: Record<string, unknown>, fallbackId: string | undefined): string {
	const id = field(payload, "job_id") || field(payload, "id") || fallbackId;
	const name = field(payload, "name") || field(payload, "title");
	const status = field(payload, "execution_status") || field(payload, "status");
	const model = observedModel(field(payload, "model_resolved"), field(payload, "model"));
	return [identityLabel(name, id, field(payload, "session_title")), status, model, payloadRuntime(payload, status)]
		.filter(Boolean)
		.join(" ");
}

function hostIdentity(value: unknown): string | undefined {
	const hostname = field(value, "hostname");
	const platform = field(value, "platform");
	const architecture = field(value, "architecture");
	const system = [platform, architecture].filter(Boolean).join("/");
	return (
		[hostname ? `hostname ${oneLineLabel(hostname, 120)}` : undefined, system ? oneLineLabel(system) : undefined]
			.filter(Boolean)
			.join(" · ") || undefined
	);
}

function machineLines(payload: Record<string, unknown>): string[] {
	const id = field(payload, "id");
	const description = field(payload, "description");
	const cwd = field(payload, "default_cwd");
	const capabilities = isRecord(payload.capabilities) ? payload.capabilities : undefined;
	const launch = isRecord(capabilities?.launch) ? capabilities.launch : undefined;
	const transport = field(launch, "transport");
	const modes = Array.isArray(launch?.modes)
		? launch.modes.filter((mode): mode is string => typeof mode === "string" && mode.trim().length > 0)
		: [];
	const metadata = [
		hostIdentity(payload),
		transport ? `launch ${oneLineLabel(transport)}` : undefined,
		modes.length > 0 ? `modes ${modes.map(mode => oneLineLabel(mode)).join("/")}` : undefined,
		launch?.steerableJobs === true ? "steerable jobs" : undefined,
		cwd ? `cwd ${oneLineLabel(cwd, 160)}` : undefined,
	]
		.filter(Boolean)
		.join(" · ");
	return [
		[
			`machine ${id ? oneLineLabel(id, 120) : "(unknown alias)"}`,
			description ? oneLineLabel(description, 120) : undefined,
		]
			.filter(Boolean)
			.join(" · "),
		...(metadata ? [`  ${metadata}`] : []),
	];
}

/**
 * One agent row: identity, state, model, timing, busy, machine, description. The Supervisor
 * route, its source/transport and the static host identity stay out of list rows; the `agent`
 * op's full view names the host.
 */
function agentLine(payload: Record<string, unknown>): string {
	const id = field(payload, "agent_id");
	const name = field(payload, "name") || field(payload, "title");
	const machine = field(payload, "machine");
	const description = field(payload, "description");
	const webhook = field(payload, "transport") === "webhook" || field(payload, "source") === "grok";
	// A configured webhook is an endpoint, not a running bot: no liveness, busy or model claims.
	const discovery = field(payload, "status");
	const status = webhook ? (discovery && discovery !== "live" ? discovery : "configured") : discovery;
	const execution = webhook ? undefined : field(payload, "execution_status");
	const model = webhook ? undefined : observedModel(field(payload, "model"));
	return [
		`agent ${identityLabel(name, id, field(payload, "session_title"))}`,
		[status, execution && execution !== status ? `execution ${execution}` : undefined, model]
			.filter(Boolean)
			.join(" "),
		webhook ? "grok-webhook" : undefined,
		webhook ? undefined : payloadRuntime(payload, execution ?? status),
		!webhook && payload.busy === true ? "busy" : undefined,
		machine ? `machine ${oneLineLabel(machine, 120)}` : undefined,
		description ? oneLineLabel(description, 120) : undefined,
	]
		.filter(Boolean)
		.join(" · ");
}

/** Whole report for the model, or the head the card shows. */
function reportLines(report: string, full: boolean): string[] {
	if (full) return [report];
	return report
		.split("\n")
		.map(item => item.trim())
		.filter(Boolean)
		.slice(0, 6)
		.map(line => oneLineLabel(line, 120));
}

const ACK_VERB: Record<string, string> = {
	steer: "steered",
	message: "messaged",
	cancel: "canceled",
	schedule: "scheduled follow-up for",
};

/** A payload value as one line of text: scalars as-is, arrays of scalars (or of `{path}`/`{file}` rows) comma-joined. */
function factValue(value: unknown): string | undefined {
	if (typeof value === "string") return value.trim() || undefined;
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (!Array.isArray(value) || value.length === 0) return undefined;
	return value
		.map(item => factValue(item) ?? field(item, "path") ?? field(item, "file") ?? JSON.stringify(item))
		.join(", ");
}

/**
 * `key value` lines for the payload fields the tool contract addresses later
 * (resume ids, schedule ids, outcome flags). Only the model-facing summary
 * carries them; the card stays compact.
 */
function factLines(payload: Record<string, unknown>, keys: readonly string[]): string[] {
	return keys.flatMap(key => {
		const value = factValue(payload[key]);
		return value === undefined ? [] : [`${key} ${value}`];
	});
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** One saved conversation from `sessions`: its resume id, title, model and where it ran. */
function sessionLine(row: Record<string, unknown>, full: boolean): string[] {
	const title = field(row, "title");
	const snippet = field(row, "snippet");
	const model = full ? field(row, "model") : observedModel(field(row, "model"));
	const cwd = field(row, "cwd");
	const line = [
		`session ${field(row, "session_id") ?? "(unknown id)"}`,
		title ? oneLineLabel(title, 80) : undefined,
		[model, field(row, "thinking")].filter(Boolean).join(" ") || undefined,
		cwd ? `cwd ${full ? cwd : oneLineLabel(cwd, 80)}` : undefined,
		field(row, "mtime"),
	]
		.filter(Boolean)
		.join(" · ");
	// The first user prompt, when the title does not already say it.
	return full && snippet && snippet !== title ? [line, `  prompt ${oneLineLabel(snippet, 240)}`] : [line];
}

/** One queued or delivered prompt of a registered agent, or a retained Grok ask. */
function deliveryLine(row: Record<string, unknown>, full: boolean): string {
	const clip = (value: string | undefined): string | undefined =>
		value === undefined ? undefined : full ? value : oneLineLabel(value, 80);
	const from = field(row, "from");
	const text = clip(field(row, "text") ?? field(row, "prompt"));
	const reply = clip(field(row, "result") ?? field(row, "answer"));
	const error = clip(field(row, "error"));
	return [
		[field(row, "id") ?? field(row, "request_id") ?? "delivery", field(row, "mode"), field(row, "status")]
			.filter(Boolean)
			.join(" "),
		from ? `from ${oneLineLabel(from, 80)}` : undefined,
		text ? `text ${text}` : undefined,
		reply ? `reply ${reply}` : undefined,
		error ? `error ${error}` : undefined,
	]
		.filter(Boolean)
		.join(" · ");
}

/** Model-facing cap on one `events` page; the whole page stays in `details.payload`. */
export const REMOTE_EVENTS_MAX_CHARS = 16_000;

/**
 * An events page as the model reads it: the raw JSON up to the cap, else the leading
 * frames that fit, re-serialized with `next_cursor` at the last one shown, and how to page on.
 */
function eventsPageText(payload: Record<string, unknown>, text: string, jobId: string | undefined): string {
	if (text.length <= REMOTE_EVENTS_MAX_CHARS) return text;
	const events = Array.isArray(payload.events) ? payload.events : [];
	const kept: unknown[] = [];
	let size = 0;
	for (const event of events) {
		size += JSON.stringify(event).length + 1;
		if (size > REMOTE_EVENTS_MAX_CHARS) break;
		kept.push(event);
	}
	const last = kept.at(-1);
	const cursor = isRecord(last) ? last.cursor : undefined;
	const target = `to:"${jobId ?? "<job id>"}"`;
	if (typeof cursor !== "number") {
		return `${text.slice(0, REMOTE_EVENTS_MAX_CHARS)}\n[Events page cut at ${REMOTE_EVENTS_MAX_CHARS.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters. Ask for fewer rows: remote op:"events" ${target} limit:<n>, then page with after:<last cursor>.]`;
	}
	// The page's next_cursor lies past frames not shown: the notice names where to resume.
	const { next_cursor: _next, ...envelope } = payload;
	const page = JSON.stringify({ ...envelope, events: kept });
	return `${page}\n[Events page truncated: ${kept.length} of ${events.length} events shown. Continue with remote op:"events" ${target} after:${cursor}.]`;
}

/**
 * Compact lines for a successful `remote` result. The card body shows them
 * under its status line; with `full` they are the model-facing result text:
 * no row caps, the whole report, the event page up to its cap.
 */
export function remoteSummaryLines(
	op: string,
	args: RemoteRenderArgs | undefined,
	details: RemoteRenderDetails | undefined,
	payload: Record<string, unknown> | undefined,
	text: string,
	full = false,
): string[] {
	const jobId = details?.jobId || args?.to || field(payload, "job_id");
	if (!payload) {
		if (text) return [full ? text : oneLineLabel(text)];
		return args?.message ? [oneLineLabel(args.message, 60)] : [];
	}
	const error = field(payload, "error");
	const errorLines = error ? [`error ${full ? error : oneLineLabel(error, 120)}`] : [];
	// A provider prompt-policy denial ended the job: final, never a transient failure to resend.
	const policyLines =
		field(payload, "termination_reason") === "provider_policy"
			? ["provider policy refusal: final; do not resend this assignment unless the user asks"]
			: [];
	switch (op) {
		case "spawn": {
			const model = observedModel(details?.model, field(payload, "model_resolved"), field(payload, "model"));
			return [
				[
					`${payload.idempotent_replay === true ? "replayed" : "spawned"} ${identityLabel(details?.name, jobId, field(payload, "session_title"))}`,
					field(payload, "status") || details?.status,
					details?.machine || field(payload, "machine"),
					model,
					details?.thinking || field(payload, "thinking"),
				]
					.filter(Boolean)
					.join(" · "),
				...errorLines,
			];
		}
		case "status": {
			const name = details?.name || field(payload, "title");
			const status = field(payload, "status") || details?.status;
			const model = observedModel(details?.model, field(payload, "model_resolved"), field(payload, "model"));
			const selector = field(payload, "model_requested");
			const requested = model || selector?.startsWith("@") ? undefined : selector;
			const thinking = details?.thinking || field(payload, "thinking");
			const machine = details?.machine || field(payload, "machine");
			const head = [
				identityLabel(name, jobId, field(payload, "session_title")),
				status,
				model,
				payload.fallback === true ? "fallback" : undefined,
				requested ? `requested ${oneLineLabel(requested, 60)}` : undefined,
				thinking,
				machine,
				payloadRuntime(payload, status),
			]
				.filter(Boolean)
				.join(" · ");
			const retry = activeSupervisorRetry(payload);
			const last = retry
				? `${retry.recoveryAttempt ? "Quota recovery" : "Retry"} ${retry.attempt}/${retry.maxAttempts} at ${new Date(retry.startedAtMs + retry.delayMs).toISOString()}`
				: field(payload, "last_tool");
			// The head shortens the model; `spawn model` needs it provider-qualified.
			const qualified = [field(payload, "model_resolved"), field(payload, "model")].find(
				candidate => candidate && !candidate.startsWith("@"),
			);
			const scheduled = Array.isArray(payload.scheduled)
				? payload.scheduled.flatMap(item => {
						const id = typeof item === "string" ? item : field(item, "schedule_id") || field(item, "id");
						return id ? [id] : [];
					})
				: [];
			const contract = full
				? [
						...(qualified && qualified !== model ? [`model ${qualified}`] : []),
						...supervisorModelFacts(payload),
						...factLines(payload, [
							"session_id",
							"steerable",
							"fallback_policy",
							"deadline",
							"quota_recoveries",
							"termination_reason",
						]),
						...(scheduled.length > 0 ? [`scheduled ${scheduled.join(", ")}`] : []),
					]
				: [];
			return [head, ...(last ? [oneLineLabel(last, 80)] : []), ...contract, ...policyLines, ...errorLines];
		}
		case "result": {
			const name = details?.name || field(payload, "title");
			const status = field(payload, "status") || details?.status;
			const report = full ? field(payload, "report") : details?.summary || field(payload, "report");
			return [
				[identityLabel(name, jobId, field(payload, "session_title")), status, payloadRuntime(payload, status)]
					.filter(Boolean)
					.join(" "),
				...(report ? reportLines(report, full) : []),
				...(payload.truncated === true ? ["truncated: the Supervisor cut this report short"] : []),
				...(full
					? [
							...factLines(payload, ["model_resolved", "thinking"]),
							...supervisorModelFacts(payload),
							...factLines(payload, [
								"exit_code",
								"termination_reason",
								"capture_error",
								"files_changed",
								"quota_recoveries",
							]),
						]
					: []),
				...policyLines,
				...errorLines,
			];
		}
		case "steer":
		case "message":
		case "cancel":
		case "schedule": {
			const scheduleId = field(payload, "schedule_id");
			const target = jobId ?? args?.scheduleId ?? scheduleId ?? "job";
			const status = field(payload, "status");
			const mode = field(payload, "mode");
			// A cancel of a job that already ended is refused: never word it as a kill.
			const refused = op === "cancel" && payload.canceled === false;
			return [
				[
					refused ? `not canceled ${target} (already ${status ?? "ended"})` : `${ACK_VERB[op]} ${target}`,
					refused ? undefined : status,
					// Only a non-default delivery mode is worth naming.
					mode && mode !== "steer" ? mode : undefined,
					payload.delivered === true ? "delivered" : payload.delivered === false ? "not delivered" : undefined,
					op === "schedule" && scheduleId ? `schedule ${scheduleId}` : undefined,
					op === "schedule" && payload.idempotent_replay === true ? "idempotent replay" : undefined,
				]
					.filter(Boolean)
					.join(" · "),
				...(full && op === "schedule" ? factLines(payload, ["child_job_id"]) : []),
				...errorLines,
			];
		}
		case "extend": {
			const maxTime = field(payload, "max_time");
			const deadline = field(payload, "deadline");
			return [
				[
					`extended ${jobId ?? "job"}`,
					maxTime ? `max_time ${maxTime}` : undefined,
					deadline ? `deadline ${deadline}` : undefined,
				]
					.filter(Boolean)
					.join(" · "),
				...errorLines,
			];
		}
		case "models": {
			const machine = field(payload, "machine") ?? "machine";
			const roles = isRecord(payload.roles) ? Object.entries(payload.roles) : [];
			const chains = isRecord(payload.fallback_chains) ? Object.entries(payload.fallback_chains) : [];
			const models = Array.isArray(payload.models) ? payload.models.filter(isRecord) : [];
			const providers = Array.isArray(payload.providers) ? payload.providers.filter(isRecord) : [];
			const rows = [
				...roles.map(([role, selector]) => `role @${role} ${String(selector)}`),
				...chains.map(
					([role, chain]) => `fallback @${role} ${Array.isArray(chain) ? chain.join(" → ") : String(chain)}`,
				),
				...models.map(model => {
					const efforts = Array.isArray(model.thinking) ? model.thinking.join("|") : "";
					return `model ${field(model, "selector") ?? "?"}${efforts ? ` (${efforts})` : ""}`;
				}),
				...providers.map(row => `provider ${field(row, "provider") ?? "?"} ${String(row.count ?? "")}`.trim()),
			];
			const roleError = field(payload, "roles_error");
			const head = `models · ${oneLineLabel(machine, 80)} · ${roles.length} roles · ${models.length || providers.length} ${models.length ? "models" : "providers"}`;
			const shown = full ? rows : rows.slice(0, 6);
			return [head, ...(roleError ? [`roles unavailable: ${oneLineLabel(roleError, 160)}`] : []), ...shown];
		}
		case "machines": {
			if (!Array.isArray(payload.machines)) return [full ? text : oneLineLabel(text || "machines")];
			const rows = payload.machines;
			if (rows.length === 0) return ["machines · no configured launch targets"];
			return [
				`machines · ${rows.length} configured launch target${rows.length === 1 ? "" : "s"} · reachability not checked`,
				...rows.flatMap(row => (isRecord(row) ? machineLines(row) : ["machine (unknown alias)"])),
			];
		}
		case "jobs":
		case "list": {
			const jobRows = Array.isArray(payload.jobs) ? payload.jobs : undefined;
			const jobs = jobRows !== undefined;
			const rows = jobRows ?? (Array.isArray(payload.agents) ? payload.agents : []);
			if (rows.length === 0) return [jobs ? `${op} · no jobs` : `${op} · no registered agent sessions`];
			let summary = plural(rows.length, "job");
			if (!jobs) {
				// Configured webhooks are prompt endpoints, never registered sessions.
				const webhooks = rows.filter(
					row => isRecord(row) && (field(row, "transport") === "webhook" || field(row, "source") === "grok"),
				).length;
				const sessions = rows.length - webhooks;
				summary = [
					sessions > 0 || webhooks === 0 ? plural(sessions, "registered agent session") : undefined,
					webhooks > 0 ? plural(webhooks, "configured webhook") : undefined,
				]
					.filter(Boolean)
					.join(" · ");
			}
			const shown = full ? rows : rows.slice(0, 8);
			// `limit` cut the roster: say how many exist so the caller can page.
			const total = typeof payload.total === "number" && payload.total > rows.length ? payload.total : undefined;
			return [
				`${op} · ${summary}${total !== undefined ? ` · total ${total}` : ""}`,
				...shown.map(row => {
					if (!isRecord(row)) return jobs ? "job" : "agent";
					const line = jobs ? jobLine(row, field(row, "id")) : agentLine(row);
					if (!full) return line;
					const session = field(row, "session_id");
					const cwd = field(row, "cwd");
					// A job row names no host; the agent line already does.
					const machine = jobs ? field(row, "machine") : undefined;
					return [
						line,
						machine ? `machine ${machine}` : undefined,
						session ? `session_id ${session}` : undefined,
						cwd ? `cwd ${cwd}` : undefined,
					]
						.filter(Boolean)
						.join(" · ");
				}),
				...(rows.length > shown.length ? [`… ${rows.length - shown.length} more ${jobs ? "jobs" : "agents"}`] : []),
				// The jobs page continues from here.
				...(full ? factLines(payload, ["next_offset"]) : []),
			];
		}
		case "agent": {
			const agent = isRecord(payload.agent) ? payload.agent : undefined;
			const counts = [
				typeof payload.queued === "number" ? `queued ${payload.queued}` : undefined,
				typeof payload.acked === "number" ? `acked ${payload.acked}` : undefined,
				typeof payload.history_length === "number" ? `history ${payload.history_length}` : undefined,
			]
				.filter(Boolean)
				.join(" · ");
			// The full lists when asked for, else the Supervisor's short previews. A webhook peer's asks are `requests`.
			const queue = full && Array.isArray(payload.queue) ? payload.queue : payload.queue_preview;
			const fullHistory = Array.isArray(payload.deliveries) ? payload.deliveries : payload.requests;
			const history = full && Array.isArray(fullHistory) ? fullHistory : payload.history_preview;
			const host = full && agent ? hostIdentity(agent.host) : undefined;
			return [
				agent ? agentLine(agent) : `agent ${oneLineLabel(jobId ?? "?", 80)}`,
				...(counts ? [counts] : []),
				...(full && agent ? factLines(agent, ["session_id", "cwd"]) : []),
				...(host ? [`host ${host}`] : []),
				...(Array.isArray(queue) ? queue.filter(isRecord) : []).map(row => `queued ${deliveryLine(row, full)}`),
				...(Array.isArray(history) ? history.filter(isRecord) : []).map(
					row => `history ${deliveryLine(row, full)}`,
				),
				// One webhook ask asked for by request_id, with its whole answer.
				...(isRecord(payload.request) ? [`request ${deliveryLine(payload.request, true)}`] : []),
				...errorLines,
			];
		}
		case "prompt": {
			const reply = field(payload, "result");
			return [
				[
					`prompted ${oneLineLabel(field(payload, "agent_id") ?? jobId ?? "agent", 80)}`,
					field(payload, "mode"),
					field(payload, "status"),
				]
					.filter(Boolean)
					.join(" · "),
				...(reply ? [`reply ${full ? reply : oneLineLabel(reply, 120)}`] : []),
				...(payload.truncated === true ? ["truncated: the Supervisor cut this reply short"] : []),
				// A webhook ask still pending is retrieved later by its request_id.
				...(full
					? factLines(payload, ["delivery_id", "request_id", "callback_id", "session_id", "machine", "note"])
					: []),
				...errorLines,
			];
		}
		case "sessions": {
			const rows = Array.isArray(payload.sessions) ? payload.sessions.filter(isRecord) : [];
			const host = field(payload, "host");
			const shown = full ? rows : rows.slice(0, 8);
			return [
				`sessions · ${plural(rows.length, "saved conversation")}${host ? ` · host ${oneLineLabel(host, 80)}` : ""}`,
				...shown.flatMap(row => sessionLine(row, full)),
				...(rows.length > shown.length ? [`… ${rows.length - shown.length} more sessions`] : []),
			];
		}
		case "session": {
			const messages = Array.isArray(payload.messages) ? payload.messages.filter(isRecord) : [];
			const title = field(payload, "title");
			const model = full ? field(payload, "model") : observedModel(field(payload, "model"));
			const cwd = field(payload, "cwd");
			const lines = messages.map(message => {
				const body = field(message, "text") ?? "";
				return `${field(message, "role") ?? "message"}: ${full ? body : oneLineLabel(body, 120)}`;
			});
			const shown = full ? lines : lines.slice(0, 6);
			return [
				[
					`session ${field(payload, "session_id") ?? args?.sessionId ?? "?"}`,
					title ? oneLineLabel(title, 80) : undefined,
					field(payload, "machine"),
					[model, field(payload, "thinking")].filter(Boolean).join(" ") || undefined,
					payload.fallback === true ? "fallback" : undefined,
					cwd ? `cwd ${full ? cwd : oneLineLabel(cwd, 80)}` : undefined,
				]
					.filter(Boolean)
					.join(" · "),
				...shown,
				...(lines.length > shown.length ? [`… ${lines.length - shown.length} more messages`] : []),
				...errorLines,
			];
		}
		case "events": {
			// Event frames are what the model inspects, up to a cap; only the card counts them.
			if (full) return [eventsPageText(payload, text, jobId)];
			const count = Array.isArray(payload.events) ? payload.events.length : undefined;
			return [count !== undefined ? `${count} events` : "events"];
		}
		default:
			return [full ? text : oneLineLabel(text || op)];
	}
}
