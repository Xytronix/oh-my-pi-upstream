/**
 * Supervisor dispatch for workload agent steps, opted into with
 * `OMP_WORKLOAD_SPAWN=supervisor` at launch.
 *
 * Each agent node (and each `for_each` item and retry) becomes one Supervisor
 * `run` that carries the launching session's linkage, so the session that
 * started the workload can observe the job as an external child instead of the
 * work living only inside this process. The node completes when the job reaches
 * a terminal status; its output is the job's final assistant message, parsed
 * and validated as JSON when the step or its agent declares an output schema.
 *
 * A Supervisor child is a plain OMP session: it has no `yield` tool and no
 * agent-specific system prompt or tool set. The agent's instructions and the
 * output contract therefore travel in the prompt, and the schema is enforced
 * here on the final message, with `retries` covering a malformed answer.
 *
 * Every job gets a `max_time` from `OMP_WORKLOAD_STEP_MAX_TIME` (default 4h):
 * the in-process path has no deadline, and the Supervisor's own default would
 * cut a long review or fix step short.
 */
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { sleepLong } from "@oh-my-pi/pi-utils";
import { cfgSupervisorMcpUrl } from "../config/fork-settings";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { callSupervisorTool, MAIN_AGENT_ID } from "../registry/agent-registry";
import {
	supervisorEventPage,
	supervisorPayload,
	supervisorSessionEvent,
	supervisorStatus,
} from "../registry/supervisor-events";
import { supervisorCallerToken } from "../registry/supervisor-caller";
import { type SupervisorCallerModelPolicy, supervisorCallerModelPolicy } from "../registry/supervisor-caller-policy";
import { SUPERVISOR_RESULT_MAX_CHARS } from "../registry/supervisor-jobs";
import {
	parseSupervisorMachines,
	resolveSupervisorLaunchModel,
	SupervisorLaunchModelError,
	type SupervisorMachine,
	UNLISTED_SUPERVISOR_MACHINE,
} from "../registry/supervisor-launch-model";
import { type DiscoveryResult, discoverAgents, getAgent } from "../task/discovery";
import { buildOutputValidator, formatValidationIssueHeadline } from "../tools/output-schema-validator";

/** `supervisor` dispatches agent steps through Supervisor; unset or `local` keeps them in-process. */
export const WORKLOAD_SPAWN_ENV = "OMP_WORKLOAD_SPAWN";
/** Supervisor machine id for dispatched steps; unset uses the Supervisor default machine. */
export const WORKLOAD_SPAWN_MACHINE_ENV = "OMP_WORKLOAD_SPAWN_MACHINE";
export const SUPERVISOR_ROOT_SESSION_ENV = "OMP_SUPERVISOR_ROOT_SESSION_ID";
export const SUPERVISOR_PARENT_SESSION_ENV = "OMP_SUPERVISOR_PARENT_SESSION_ID";
export const SUPERVISOR_PARENT_AGENT_ENV = "OMP_SUPERVISOR_PARENT_AGENT_ID";
export const SUPERVISOR_PARENT_TOOL_CALL_ENV = "OMP_SUPERVISOR_PARENT_TOOL_CALL_ID";
/** Per-job Supervisor `max_time` (e.g. `90m`, `6h`); unset is {@link DEFAULT_STEP_MAX_TIME}. */
export const WORKLOAD_STEP_MAX_TIME_ENV = "OMP_WORKLOAD_STEP_MAX_TIME";
const DEFAULT_STEP_MAX_TIME = "4h";

const DEFAULT_POLL_INTERVAL_MS = 3_000;
const CALL_TIMEOUT_MS = 30_000;
/** A Supervisor that stays unreachable this long fails the attempt; the job itself is left running. */
const UNREACHABLE_BUDGET_MS = 10 * 60_000;
const EVENTS_PAGE_LIMIT = 500;

/** Resolved Supervisor backend for one workload run. */
export interface WorkloadSupervisorDispatch {
	url: string;
	/** The launching settings: each step's model resolves under its roles, grants and model policy. */
	settings: Settings;
	machine?: string;
	/** Root linkage; unset falls back to the parent, then to the workload's own session. */
	rootSessionId?: string;
	/** The session that consumes each job's result; unset is the workload's own session. */
	parentSessionId?: string;
	parentAgentId: string;
	/** Prefix of each node's `parent_tool_call_id`; the workload session id and node label make it unique. */
	parentToolCallId: string;
	/** Supervisor `max_time` of every dispatched job. */
	maxTime: string;
	pollIntervalMs: number;
	fetch?: FetchImpl;
	/** Sent as the Supervisor caller token header on every call; never logged. */
	callerToken?: string;
	/** The launching session's model policy, applied by the Supervisor to every dispatched job. */
	callerModelPolicy?: SupervisorCallerModelPolicy;
	/** One agent discovery per run, shared by every dispatched node. */
	agents?: Promise<DiscoveryResult>;
	/** One `machines` lookup per run: what runs the dispatched jobs decides how a model is sent. */
	destination?: Promise<SupervisorMachine>;
}

/** Test seams for the Supervisor transport; runtime callers pass nothing. */
export interface WorkloadSupervisorOverrides {
	fetch?: FetchImpl;
	pollIntervalMs?: number;
}

/**
 * Read the dispatch backend from the launch environment. `undefined` keeps the
 * in-process spawn path; a `supervisor` request without a configured endpoint is
 * an error rather than a silent local run.
 */
export function resolveWorkloadSupervisor(
	settings: Settings,
	env: Record<string, string | undefined>,
	overrides: WorkloadSupervisorOverrides = {},
): WorkloadSupervisorDispatch | undefined {
	const mode = env[WORKLOAD_SPAWN_ENV]?.trim() ?? "";
	if (mode === "" || mode === "local") return undefined;
	if (mode !== "supervisor") {
		throw new Error(`${WORKLOAD_SPAWN_ENV}=${mode} is not supported; use "supervisor" or "local".`);
	}
	const url = cfgSupervisorMcpUrl.get(settings)?.trim() ?? "";
	if (!url) {
		throw new Error(
			`${WORKLOAD_SPAWN_ENV}=supervisor needs supervisor.mcpUrl; no agent step was dispatched locally instead.`,
		);
	}
	const read = (key: string): string | undefined => env[key]?.trim() || undefined;
	const machine = read(WORKLOAD_SPAWN_MACHINE_ENV);
	const rootSessionId = read(SUPERVISOR_ROOT_SESSION_ENV);
	const parentSessionId = read(SUPERVISOR_PARENT_SESSION_ENV);
	const callerToken = supervisorCallerToken(settings, env);
	const callerModelPolicy = supervisorCallerModelPolicy(settings);
	return {
		url,
		settings,
		...(machine ? { machine } : {}),
		...(rootSessionId ? { rootSessionId } : {}),
		...(parentSessionId ? { parentSessionId } : {}),
		parentAgentId: read(SUPERVISOR_PARENT_AGENT_ENV) ?? MAIN_AGENT_ID,
		parentToolCallId: read(SUPERVISOR_PARENT_TOOL_CALL_ENV) ?? "workload",
		maxTime: read(WORKLOAD_STEP_MAX_TIME_ENV) ?? DEFAULT_STEP_MAX_TIME,
		pollIntervalMs: overrides.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
		...(overrides.fetch ? { fetch: overrides.fetch } : {}),
		...(callerToken ? { callerToken } : {}),
		...(callerModelPolicy ? { callerModelPolicy } : {}),
	};
}

/** One dispatched node, already interpolated. */
export interface SupervisorStepRequest {
	assignment: string;
	agent: string;
	model?: string;
	effort?: string;
	/** The run's catalog when it has one; without it roles resolve through their configured values. */
	modelRegistry?: ModelRegistry;
	outputSchema?: unknown;
	/** Node label: step id, fan-out item and retry suffix. */
	label: string;
	workloadName: string;
	cwd: string;
	/** The workload's own session id: unique per run, and the linkage when none was provided. */
	sessionId: string;
	signal?: AbortSignal;
}

/** Same fields as the runner's attempt record for an agent step. */
export interface SupervisorStepOutcome {
	ok: boolean;
	output?: unknown;
	durationMs: number;
	resolvedModel?: string;
	error?: string;
}

/** Supervisor display titles must be short identifiers: `review_1-2` becomes `Review12`. */
export function supervisorStepTitle(label: string): string {
	const title = label
		.split(/[^A-Za-z0-9]+/)
		.filter(Boolean)
		.map(part => part.charAt(0).toUpperCase() + part.slice(1))
		.join("");
	const named = /^[A-Za-z]/.test(title) ? title : `Step${title}`;
	return named.slice(0, 32);
}

/** The prompt a Supervisor child receives: agent instructions, assignment, and the output contract. */
export function supervisorStepPrompt(options: {
	agentName: string;
	agentPrompt: string;
	assignment: string;
	label: string;
	workloadName: string;
	jsonSchema?: unknown;
}): string {
	const sections = [
		`You are the \`${options.agentName}\` agent for step \`${options.label}\` of the \`${options.workloadName}\` workload. Follow these agent instructions:`,
		`<agent-instructions>\n${options.agentPrompt.trim()}\n</agent-instructions>`,
		`# Assignment\n\n${options.assignment.trim()}`,
	];
	if (options.jsonSchema !== undefined) {
		sections.push(
			[
				"# Output",
				"",
				"This session has no `yield` tool: ignore any instruction above about `yield`, incremental sections, idle finalization, or not writing JSON.",
				"End with one final message containing only JSON (no prose, no code fence) that validates against this JSON Schema:",
				"",
				JSON.stringify(options.jsonSchema, null, 2),
			].join("\n"),
		);
	}
	return sections.join("\n\n");
}

/** Parse a final message as JSON, tolerating one surrounding code fence. */
export function parseFinalJson(text: string): { value?: unknown; error?: string } {
	let body = text.trim();
	const fenced = /^```[A-Za-z0-9_-]*\s*\n([\s\S]*?)\n?```$/.exec(body);
	if (fenced) body = fenced[1]!.trim();
	try {
		return { value: JSON.parse(body) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

async function call(
	dispatch: WorkloadSupervisorDispatch,
	name: string,
	args: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	const outcome = await callSupervisorTool(dispatch.fetch ?? fetch, dispatch.url, name, args, {
		timeoutMs: CALL_TIMEOUT_MS,
		callerToken: dispatch.callerToken,
		...(signal ? { signal } : {}),
	});
	if (!outcome.ok) throw new Error(outcome.error ?? `Supervisor ${name} failed`);
	return supervisorPayload(outcome.result);
}

/** What runs the dispatched jobs, as `machines` lists it; an unlisted or unreadable one is an omp host. */
async function supervisorMachine(
	dispatch: WorkloadSupervisorDispatch,
	signal?: AbortSignal,
): Promise<SupervisorMachine> {
	let payload: Record<string, unknown>;
	try {
		payload = await call(dispatch, "machines", {}, signal);
	} catch {
		return UNLISTED_SUPERVISOR_MACHINE;
	}
	const { byId, defaultId } = parseSupervisorMachines(payload);
	const id = dispatch.machine ?? defaultId;
	return (id ? byId.get(id) : undefined) ?? UNLISTED_SUPERVISOR_MACHINE;
}

/** The full text of the job's last assistant message, read from its event log. */
async function finalAssistantText(
	dispatch: WorkloadSupervisorDispatch,
	jobId: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	let after = 0;
	let text: string | undefined;
	for (;;) {
		const page = supervisorEventPage(
			await call(dispatch, "events", { job_id: jobId, after, limit: EVENTS_PAGE_LIMIT }, signal),
			after,
		);
		if (page.reset) text = undefined;
		for (const row of page.events) {
			const event = supervisorSessionEvent(row.event);
			if (event?.type !== "message_end" || event.message.role !== "assistant") continue;
			const content = event.message.content
				.map(block => (block.type === "text" ? block.text : ""))
				.join("")
				.trim();
			if (content) text = content;
		}
		if (!page.has_more) return text;
		after = page.next_cursor;
	}
}

/** Dispatch one node through Supervisor and wait for its terminal result. */
export async function runSupervisorAgentStep(
	dispatch: WorkloadSupervisorDispatch,
	request: SupervisorStepRequest,
): Promise<SupervisorStepOutcome> {
	const started = Bun.nanoseconds();
	const elapsed = () => Math.round((Bun.nanoseconds() - started) / 1_000_000);
	const fail = (error: string, extra: Partial<SupervisorStepOutcome> = {}): SupervisorStepOutcome => ({
		ok: false,
		durationMs: elapsed(),
		error,
		...extra,
	});
	const { signal } = request;

	dispatch.agents ??= discoverAgents(request.cwd);
	const discovery = await dispatch.agents;
	const agent = getAgent(discovery.agents, request.agent);
	if (!agent) {
		const available = discovery.agents.map(candidate => candidate.name).join(", ") || "none";
		return fail(`Unknown agent "${request.agent}". Available: ${available}`);
	}
	const schema = request.outputSchema !== undefined ? request.outputSchema : agent.output;
	const built = schema !== undefined ? buildOutputValidator(schema) : {};
	if (built.error) return fail(`Output schema is unusable: ${built.error}`);

	const rootSessionId = dispatch.rootSessionId ?? dispatch.parentSessionId ?? request.sessionId;
	// The workload consumes the result, so it stays the parent even under a launching session's root:
	// a job naming that session as its parent would be delivered into its transcript as well.
	const parentSessionId = dispatch.parentSessionId ?? request.sessionId;
	const args: Record<string, unknown> = {
		prompt: supervisorStepPrompt({
			agentName: agent.name,
			agentPrompt: agent.systemPrompt,
			assignment: request.assignment,
			label: request.label,
			workloadName: request.workloadName,
			...(built.validator ? { jsonSchema: built.jsonSchema } : {}),
		}),
		title: supervisorStepTitle(request.label),
		steerable: true,
		max_time: dispatch.maxTime,
		cwd: request.cwd,
		parent_session_id: parentSessionId,
		root_session_id: rootSessionId,
		parent_agent_id: dispatch.parentAgentId,
		parent_tool_call_id: `${dispatch.parentToolCallId}:${request.sessionId}:${request.label}`,
	};
	if (dispatch.machine) args.machine = dispatch.machine;
	// The step's model resolves as a `remote` launch's does: roles to their configured model, approved
	// under this run's grants and model policy, written the way the destination reads it.
	dispatch.destination ??= supervisorMachine(dispatch, signal);
	try {
		const launch = await resolveSupervisorLaunchModel(
			{ settings: dispatch.settings, ...(request.modelRegistry ? { modelRegistry: request.modelRegistry } : {}) },
			(await dispatch.destination).destination,
			{ model: request.model, thinking: request.effort, defaultModel: true, agent },
		);
		if (launch.model) args.model = launch.model;
		if (launch.thinking) args.thinking = launch.thinking;
		if (launch.fallback) args.fallback = launch.fallback;
	} catch (error) {
		if (!(error instanceof SupervisorLaunchModelError)) throw error;
		return fail(`${error.message} No job was launched.`);
	}
	if (dispatch.callerModelPolicy) args.caller_model_policy = dispatch.callerModelPolicy;

	if (signal?.aborted) return fail("aborted");
	let jobId: string;
	try {
		const receipt = await call(dispatch, "run", args, signal);
		jobId = typeof receipt.job_id === "string" ? receipt.job_id : "";
		if (!jobId.startsWith("sub_")) return fail("Supervisor returned no job id");
	} catch (error) {
		return fail(`Supervisor run failed: ${error instanceof Error ? error.message : String(error)}`);
	}

	let status: Record<string, unknown> | undefined;
	let lastReached = Date.now();
	let lastError = "";
	while (!signal?.aborted) {
		try {
			const payload = await call(dispatch, "status", { job_id: jobId }, signal);
			lastReached = Date.now();
			if (supervisorStatus(payload.status) !== "running") {
				status = payload;
				break;
			}
		} catch (error) {
			if (signal?.aborted) break;
			lastError = error instanceof Error ? error.message : String(error);
			if (Date.now() - lastReached >= UNREACHABLE_BUDGET_MS) {
				return fail(`Supervisor unreachable while ${jobId} ran (${lastError}); the job was left running`);
			}
		}
		await sleepLong(dispatch.pollIntervalMs, signal).catch(() => {});
	}
	if (!status) {
		try {
			await call(dispatch, "cancel", { job_id: jobId });
		} catch {
			// Best effort: an aborted run reports the abort whether or not cancellation landed.
		}
		return fail("aborted");
	}

	let result: Record<string, unknown>;
	try {
		result = await call(dispatch, "result", { job_id: jobId, max_chars: SUPERVISOR_RESULT_MAX_CHARS }, signal);
	} catch (error) {
		return fail(`Supervisor result for ${jobId} failed: ${error instanceof Error ? error.message : String(error)}`);
	}
	const model = typeof result.model_resolved === "string" && result.model_resolved ? result.model_resolved : undefined;
	const thinking = typeof result.thinking === "string" && result.thinking ? result.thinking : undefined;
	const resolved = model ? { resolvedModel: thinking ? `${model}:${thinking}` : model } : {};
	const terminal =
		result.termination_reason === "timed_out" ? "timed_out" : (supervisorStatus(result.status) ?? status.status);
	if (terminal !== "done" || (typeof result.exit_code === "number" && result.exit_code !== 0)) {
		const detail = [result.report, result.fallback_reason]
			.map(text => (typeof text === "string" ? text.trim().split("\n").at(-1)?.slice(0, 300) : undefined))
			.find(Boolean);
		return fail(
			`Supervisor job ${jobId} ended ${String(terminal)}${typeof result.exit_code === "number" ? ` (exit ${result.exit_code})` : ""}${detail ? `: ${detail}` : ""}`,
			resolved,
		);
	}

	let text = typeof result.report === "string" ? result.report : "";
	if (result.truncated === true) {
		try {
			text = (await finalAssistantText(dispatch, jobId, signal)) ?? text;
		} catch (error) {
			return fail(
				`Supervisor job ${jobId} report was truncated and its event log could not be read: ${error instanceof Error ? error.message : String(error)}`,
				resolved,
			);
		}
	}
	if (!built.validator) return { ok: true, output: text, durationMs: elapsed(), ...resolved };

	const parsed = parseFinalJson(text);
	if (parsed.error !== undefined) {
		return fail(`Supervisor job ${jobId} final message is not JSON: ${parsed.error}`, { output: text, ...resolved });
	}
	const value = built.validator.normalize(parsed.value);
	const validation = built.validator.validate(value);
	if (!validation.success) {
		const headline = formatValidationIssueHeadline(validation.issues[0]) ?? "schema validation failed";
		return fail(`Supervisor job ${jobId} output violates output_schema: ${headline}`, { output: value, ...resolved });
	}
	return { ok: true, output: value, durationMs: elapsed(), ...resolved };
}
