/**
 * AgentRegistry - Process-global registry of agents (the main session plus
 * every subagent), keyed by stable id.
 *
 * Tracks each agent's status and (when live) its AgentSession so peers can be
 * addressed by id (`agent://`, `task resume`, `history://`). Sessions are
 * registered explicitly at creation; finished agents stay registered as
 * `idle` (live) or `parked` (session disposed, ref + sessionFile retained for
 * revival) and are only removed on explicit release/teardown.
 */

import type { AgentPeerMetadata, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { logger, withTimeout } from "@oh-my-pi/pi-utils";
import { findScopedSettings } from "../config/settings";
import type { Settings } from "../config/settings";
import type { IrcMessage, IrcSendOptions } from "../irc/bus";
import type { MCPToolGrant } from "../mcp/manager";
import type { AgentSession } from "../session/agent-session";
import { type AgentSessionHandle, isLocalAgentSession } from "../session/agent-session-handle";
import type { AiuTotals } from "../session/aiu-billing";
import { type ProjectPathMove, remapMovePath } from "../session/move-control";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { AgentAwaits, type AgentAwaitsApi } from "./agent-awaits";
import { oneLineLabel } from "../task/task-details";
import {
	type AgentExecution,
	type AgentMetricsSummary,
	type AgentStatus,
	type ExternalAgentControls,
	type ExternalAgentExecution,
	MAIN_AGENT_ID,
} from "./agent-hub-types";
import { noteAgentArrival } from "../ui/tools/agent-identity";
import { cfgSupervisorMcpUrl } from "../config/fork-settings";
import { SUPERVISOR_CALLER_TOKEN_HEADER, supervisorCallerToken } from "./supervisor-caller";
export { MAIN_AGENT_ID };
export type { AgentStatus, AgentMetricsSummary };

/** External transport always has a finite deadline, including indefinite IRC waits. */
const DEFAULT_IRC_TIMEOUT_MS = 120_000;

/**
 * Time a Supervisor prompt call needs beyond its wait_seconds: a Grok webhook
 * POST alone may take 30 s before the wait starts, plus network.
 */
export const SUPERVISOR_PROMPT_MARGIN_MS = 45_000;

/**
 * - `main`/`sub`: the user-facing agent tree (driving agent + task subagents).
 * - `advisor`: a passive review transcript persisted like a subagent for usage
 *   attribution and Agent Hub observability, but never a peer — hidden from
 *   agent-facing rosters (`proc://`, `history://`) and not messageable/revivable.
 * - `external`: a Supervisor execution or virtual messaging endpoint; never a local session.
 */
export type AgentKind = "main" | "sub" | "advisor" | "external";

/**
 * Run lifecycle milestones, stamped as they happen and scoped to the CURRENT
 * run: they are cleared when the ref re-enters `running` for a follow-up or
 * wake turn. These boundaries let the parent distinguish a genuinely working
 * agent from one whose accepted result never terminalized.
 */
export interface AgentRunLifecycle {
	/** Observed start of the current run, not the age of its registration. */
	startedAt?: number;
	/** When the run produced its final response (an accepted terminal `yield`). */
	responseAt?: number;
	/** When the run's final result was accepted by its driver. */
	acceptedAt?: number;
	/** When the ref last left `running` for a terminal status. */
	terminalAt?: number;
}

/** Historical identity and telemetry that remain available after the live session is disposed. */
export interface AgentHistorySummary {
	agent?: string;
	modelRole?: string;
	resolvedModel?: string;
	/** Whether the last resolved model was selected by retry fallback routing. */
	resolvedModelIsFallback?: boolean;
	metrics?: AgentMetricsSummary;
	/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
	directCost?: number;
	/** Cumulative own-session AI credits (assistant and model_usage calls), excluding nested task results. */
	directAiu?: AiuTotals;
	readOnly?: boolean;
	/** Id of the main session whose subagent tree this agent belongs to, recorded at spawn or restore. */
	rootSessionId?: string;
	/** Durable task output artifact, when the executor wrote one. */
	outputPath?: string;
	/** Captured isolated-worktree patch, when patch capture succeeded. */
	patchPath?: string;
	/** Isolated branch identity, when branch-mode capture succeeded. */
	branchName?: string;
	/** Captured nested-repo patches (`<id>.nested-<n>-<path>.patch`), one per nested repository the agent changed. */
	nestedPatchPaths?: string[];
	/** Where it ran, as the extension that runs it elsewhere reported it (`ctx.startAgent`). */
	execution?: AgentExecution;
	/**
	 * The MCP tools the agent's view saw when its session last closed (see `MCPManagerApi.closeToolScope`);
	 * its revive reopens exactly that view. A view with none shares {@link NO_MCP_TOOL_GRANTS}.
	 */
	mcpToolGrants?: readonly MCPToolGrant[];
}

/** The grants of every record whose MCP view had none: one frozen array, not one per record. */
const NO_MCP_TOOL_GRANTS: readonly MCPToolGrant[] = Object.freeze([]);

// Keep backend instances off the wire: thread bridges serialize refs.
const kTranscriptStorage = Symbol("agent-registry.transcript-storage");

export interface AgentRef {
	id: string;
	/** Unique per ref object, minted by the owning registry; `register`/`reopen` mint a new one. */
	readonly generation: number;
	displayName: string;
	/** Observed session title, distinct from the launch/display name. */
	sessionTitle?: string;
	/** Presentation-only metadata for virtual peers with no execution observation. */
	peer?: AgentPeerMetadata;
	kind: AgentKind;
	parentId?: string;
	/** Durable ownership of external executions; not a permission grant. */
	parentSessionId?: string;
	rootSessionId?: string;
	execution?: ExternalAgentExecution;
	external?: ExternalAgentControls;
	/** Identity of the live spawner, independent of its registry name. */
	parentSessionKey?: string;
	status: AgentStatus;
	/** Null when parked/aborted or externally hosted. */
	session: AgentSessionHandle | null;
	sessionFile: string | null;
	createdAt: number;
	lastActivity: number;
	/** Short gist of what the agent is currently doing (latest intent or tool), for the work-aware roster. Display-only. */
	activity?: string;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Supervisor messaging endpoint, independent of local session revival. */
	deliverExternal?: (message: IrcMessage, options?: IrcSendOptions) => Promise<string | undefined>;
	/** Current-run timing and result-delivery milestones. */
	lifecycle?: AgentRunLifecycle;
	/**
	 * Driven by an extension that runs it elsewhere (`ctx.startAgent`): it never has a local session, its `status` is
	 * the truth about whether it runs, its transcript is `sessionFile`, and messages reach it through its bus receiver.
	 */
	runsElsewhere?: true;
	[kTranscriptStorage]?: SessionStorage;
}

/**
 * The custom backend owning this ref's transcript, retained after its session detaches. A ref without a
 * transcript file has none: an unsaved session's in-memory store holds nothing another reader could open.
 */
export function agentTranscriptStorage(ref: AgentRef): SessionStorage | undefined {
	return ref.sessionFile ? ref[kTranscriptStorage] : undefined;
}

function localTranscriptStorage(session: AgentSessionHandle | null): SessionStorage | undefined {
	return session && isLocalAgentSession(session) ? session.sessionManager?.getStorage?.() : undefined;
}

function setTranscriptStorage(ref: AgentRef, storage: SessionStorage | undefined): void {
	storage = customSessionStorage(storage);
	if (storage) {
		Object.defineProperty(ref, kTranscriptStorage, { value: storage, configurable: true });
	} else if (ref[kTranscriptStorage]) {
		delete ref[kTranscriptStorage];
	}
}

export type AgentRefExpectation = AgentRef | AgentSessionHandle;

const kMintedRef = Symbol("agent-registry.ref");

/** Whether `value` is a ref object minted by an {@link AgentRegistry} on this thread (thread bridges encode these). */
export function isMintedAgentRef(value: unknown): value is AgentRef {
	return typeof value === "object" && value !== null && Reflect.get(value, kMintedRef) === true;
}

/**
 * Whether messaging `ref` resumes it: a live `idle` agent, or a `parked` or
 * killed one whose transcript is on disk. Task summaries use it to tell the
 * parent to resume a stopped agent instead of redoing its work.
 */
export function isResumable(ref: AgentRef | undefined): boolean {
	if (ref?.status === "idle") return true;
	return (ref?.status === "parked" || ref?.status === "aborted") && ref.sessionFile !== null;
}

/**
 * Supervisor jobs of a live session homed on this thread. A session handle for
 * another thread carries none: Supervisor jobs stay with their top-level session.
 */
export function sessionSupervisorJobs(session: AgentSessionHandle | null | undefined): AgentSession["supervisorJobs"] {
	return session && "supervisorJobs" in session ? (session as AgentSession).supervisorJobs : undefined;
}

export type RegistryEvent =
	| { type: "registered"; ref: AgentRef }
	| { type: "status_changed"; ref: AgentRef }
	| { type: "metadata_changed"; ref: AgentRef }
	| { type: "removed"; ref: AgentRef };

/** Listener for {@link AgentRegistryApi.onChange}. */
export type RegistryListener = (event: RegistryEvent) => void;

export interface RegisterInput {
	id: string;
	displayName: string;
	sessionTitle?: string;
	peer?: AgentPeerMetadata;
	kind: AgentKind;
	parentId?: string;
	parentSessionId?: string;
	rootSessionId?: string;
	execution?: ExternalAgentExecution;
	external?: ExternalAgentControls;
	deliverExternal?: AgentRef["deliverExternal"];
	/** Live identity of the session that spawned this agent. */
	parentSessionKey?: string;
	session: AgentSessionHandle | null;
	sessionFile?: string | null;
	/** Backend of a restored transcript without an attached session. */
	sessionStorage?: SessionStorage;
	status?: AgentStatus;
	/** Last persisted task summary, when restoring a historical agent. */
	activity?: string;
	/** Original registration timestamp, when known from persisted history. */
	createdAt?: number;
	/** Last transcript activity timestamp, when known from persisted history. */
	lastActivity?: number;
	/** Persisted identity and telemetry restored after the live observer is gone. */
	history?: AgentHistorySummary;
	/** Run lifecycle milestones restored from persisted history, when known. */
	lifecycle?: AgentRunLifecycle;
	/** See {@link AgentRef.runsElsewhere}. */
	runsElsewhere?: true;
}
/** Supervisor routes minted OMP ids and explicitly namespaced, configured Grok ids. */
const SUPERVISOR_ID_PATTERN = /^(agt_|sub_)/;
const GROK_PEER_ID_PATTERN = /^grok-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Whether a new execution observation differs beyond its advancing run duration. */
function executionObservationChanged(
	previous: ExternalAgentExecution | undefined,
	next: ExternalAgentExecution,
): boolean {
	if (!previous) return true;
	const keys = new Set([...Object.keys(previous), ...Object.keys(next)] as Array<keyof ExternalAgentExecution>);
	for (const key of keys) {
		if (key !== "durationMs" && previous[key] !== next[key]) return true;
	}
	return false;
}

interface SupervisorPromptOutcome {
	ok: boolean;
	replyText?: string;
	error?: string;
}
/** Shared transport for lazily addressed peers and owned external executions. */
interface SupervisorPromptArgs {
	fetchImpl: FetchImpl;
	mcpUrl: string;
	agentId: string;
	text: string;
	from: string;
	fromPeer?: AgentPeerMetadata;
	/** Runtime-owned sender session id; Supervisor refuses targets resolving to it. */
	senderSessionId?: string;
	/** OMP delivery mode; one-shot webhook peers leave it unset. */
	mode: "steer" | "follow_up" | "aside" | undefined;
	awaitReply: boolean;
	timeoutMs?: number;
	signal?: AbortSignal;
	/** Sent as the caller token header; never logged. */
	callerToken?: string;
}

interface SupervisorToolOutcome {
	ok: boolean;
	result?: unknown;
	error?: string;
}

function supervisorTimeoutMs(timeoutMs: number | undefined): number {
	return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
		? Math.min(timeoutMs, 2_147_483_647)
		: DEFAULT_IRC_TIMEOUT_MS;
}

/**
 * Matches the error a Supervisor tool returns when a job's capture log is gone, e.g.
 * `RPC log unavailable: open /home/user/.omp/supervisor/logs/<job>.log: no such file or directory`
 * from `events` after the log was deleted or the Supervisor moved hosts. The Supervisor sends it as
 * free text, with no structured code, so this mirrors that message; update it with the message.
 */
export const SUPERVISOR_CAPTURE_LOG_GONE_RE = /\bRPC log unavailable\b/i;

/** Shared JSON-RPC transport for Supervisor tools; does not register or resolve peers. */
export async function callSupervisorTool(
	fetchImpl: FetchImpl,
	mcpUrl: string,
	name: string,
	args: Record<string, unknown>,
	options: { timeoutMs?: number; signal?: AbortSignal; callerToken?: string } = {},
): Promise<SupervisorToolOutcome> {
	if (options.signal?.aborted) {
		return {
			ok: false,
			error: options.signal.reason instanceof Error ? options.signal.reason.message : "Send aborted",
		};
	}
	const controller = new AbortController();
	const timeoutMs = supervisorTimeoutMs(options.timeoutMs);
	try {
		return await withTimeout(
			readSupervisorTool(fetchImpl, mcpUrl, name, args, controller.signal, options.callerToken),
			timeoutMs,
			`Supervisor ${name} timed out`,
			options.signal,
		);
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		controller.abort();
	}
}

async function readSupervisorTool(
	fetchImpl: FetchImpl,
	mcpUrl: string,
	name: string,
	args: Record<string, unknown>,
	signal: AbortSignal,
	callerToken: string | undefined,
): Promise<SupervisorToolOutcome> {
	let res: Response;
	try {
		res = await fetchImpl(mcpUrl, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...(callerToken ? { [SUPERVISOR_CALLER_TOKEN_HEADER]: callerToken } : {}),
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: `omp-hub-${Date.now()}`,
				method: "tools/call",
				params: { name, arguments: args },
			}),
			signal,
		});
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	let payload: unknown;
	try {
		const contentType = res.headers.get("content-type") ?? "";
		if (!res.ok) {
			return { ok: false, error: `HTTP ${res.status}` };
		}
		if (contentType.includes("text/event-stream")) {
			const sseText = await res.text();
			for (const line of sseText.split("\n")) {
				const trimmed = line.trim();
				if (!trimmed.startsWith("data:")) continue;
				const data = trimmed.slice(5).trim();
				if (!data || data === "[DONE]") continue;
				try {
					payload = JSON.parse(data) as unknown;
				} catch {
					continue;
				}
			}
		} else {
			payload = (await res.json()) as unknown;
		}
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
	if (!payload || typeof payload !== "object") return { ok: false, error: "empty MCP response" };
	const rpc = payload as { error?: { message?: unknown }; result?: unknown };
	if (rpc.error) {
		return { ok: false, error: typeof rpc.error.message === "string" ? rpc.error.message : "MCP error" };
	}
	const result = rpc.result;
	if (result && typeof result === "object" && "isError" in result && result.isError) {
		return { ok: false, error: supervisorResultText(result) || `${name} rejected` };
	}
	return { ok: true, result };
}

function supervisorResultText(result: unknown): string {
	if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) {
		return "";
	}
	return result.content
		.map(block => (block && typeof block.text === "string" ? block.text : ""))
		.join("\n")
		.trim();
}

export async function callSupervisorPrompt(args: SupervisorPromptArgs): Promise<SupervisorPromptOutcome> {
	const waitSeconds = args.awaitReply
		? Math.max(1, Math.min(120, Math.floor(supervisorTimeoutMs(args.timeoutMs) / 1000)))
		: 0;
	const outcome = await callSupervisorTool(
		args.fetchImpl,
		args.mcpUrl,
		"prompt",
		{
			agent_id: args.agentId,
			text: args.text,
			...(args.mode ? { mode: args.mode } : {}),
			wait_seconds: waitSeconds,
			wait_for: args.awaitReply ? "ack" : "none",
			from: args.from,
			...(args.senderSessionId ? { sender_session_id: args.senderSessionId } : {}),
			source: { ...args.fromPeer, kind: "agent", from: args.from },
		},
		// The client must outlast Supervisor's own wait, or a delivered prompt reads as a failure.
		{
			timeoutMs: waitSeconds * 1000 + SUPERVISOR_PROMPT_MARGIN_MS,
			signal: args.signal,
			callerToken: args.callerToken,
		},
	);
	if (!outcome.ok) return { ok: false, error: outcome.error };
	return { ok: true, replyText: supervisorReceiptReply(supervisorResultText(outcome.result)) };
}

/**
 * The peer's answer carried in a Supervisor prompt receipt, if any. The receipt
 * itself (delivery id, status, `delivered`) is not an answer: a peer acks a
 * message as soon as it is injected with an empty `result`, and replies, if at
 * all, with its own message.
 */
function supervisorReceiptReply(text: string): string | undefined {
	let receipt: unknown;
	try {
		receipt = JSON.parse(text);
	} catch {
		return undefined;
	}
	if (!receipt || typeof receipt !== "object" || !("result" in receipt)) return undefined;
	return typeof receipt.result === "string" && receipt.result.trim() ? receipt.result : undefined;
}

/** Resolve a Supervisor id lazily; no discovery, registration, or network I/O. */
export function resolveSupervisorPeer(
	id: string,
	settings: Settings | undefined,
	fetchOverride?: FetchImpl,
): AgentRef | undefined {
	if (!SUPERVISOR_ID_PATTERN.test(id) && !GROK_PEER_ID_PATTERN.test(id)) return undefined;
	const url = settings ? cfgSupervisorMcpUrl.get(settings) : undefined;
	if (typeof url !== "string" || !url.trim()) return undefined;
	const mcpUrl = url.trim();
	return {
		id,
		// Resolved per lookup and never registered; registry-minted generations start at 1.
		generation: 0,
		displayName: id,
		peer: { route: GROK_PEER_ID_PATTERN.test(id) ? "grok-webhook" : "supervisor" },
		kind: "external",
		status: "idle",
		session: null,
		sessionFile: null,
		createdAt: Date.now(),
		lastActivity: Date.now(),
		deliverExternal: async (message, options) => {
			const outcome = await callSupervisorPrompt({
				fetchImpl: fetchOverride ?? fetch,
				mcpUrl,
				callerToken: supervisorCallerToken(settings),
				agentId: id,
				text: message.body,
				from: message.from,
				fromPeer: message.fromPeer,
				senderSessionId: options?.senderSessionId,
				mode: GROK_PEER_ID_PATTERN.test(id) ? undefined : "aside",
				awaitReply: options?.expectsReply === true,
				timeoutMs: options?.timeoutMs,
				signal: options?.signal,
			});
			if (!outcome.ok) throw new Error(`supervisor failed — ${outcome.error ?? "unknown error"}`);
			return outcome.replyText;
		},
	};
}

/** Public surface of the process-global agent registry, implemented locally on main and by a proxy in workers. */
export interface AgentRegistryApi {
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi;
	/** Register (or replace) the ref for `input.id`; always mints a new generation. */
	register(input: RegisterInput): AgentRef;
	/** Register an absent id, or reuse the exact detached `parked` ref `expected`. */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined;
	/** Start a fresh `parked` generation for the killed ref `expected`. */
	reopen(id: string, expected: AgentRef): AgentRef | undefined;
	/**
	 * Reserve `id` for a fresh launch in one step, or confirm a reservation. Without `token`: when no launch holds a
	 * reservation of `id` and no agent holds it, reserve it and return a new token; a parked agent without a session
	 * lets the reservation through, since only `freeAgentIdForSpawn`, which the launch runs while it holds the
	 * reservation, can tell a dead one it reclaims from one that is revivable (a refusal there releases the
	 * reservation). Else `undefined`. With `token`: `token` when it holds the reservation of `id`, else `undefined`.
	 */
	reserveLaunch(id: string, token?: string): string | undefined;
	/** Release the launch reservation of `id` when `token` holds it. */
	releaseLaunch(id: string, token: string): void;
	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean;
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void;
	/** Transition `id` to `status` when it still matches `expected`. */
	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean;
	/** Record that the current run handed over its final result. */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean;
	/** Accepted-but-running refs whose run already finished. */
	staleAcceptedRuns(): AgentRef[];
	/** Record a roster heartbeat for `id` when it still matches `expected`. */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void;
	/** Attach a live session to `id` when it still matches `expected`. */
	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean;
	/** Detach the live session of `id` when it still matches `expected`. */
	detachSession(id: string, expected?: AgentRefExpectation): boolean;
	/** Remove `id` when it still matches `expected`. */
	unregister(id: string, expected?: AgentRefExpectation): boolean;
	/** The current ref for `id`. */
	get(id: string): AgentRef | undefined;
	/** Every registered ref, in registration order; a shared snapshot, so never mutate it. */
	list(): readonly AgentRef[];
	/** Every alive non-advisor agent except `id`. */
	listVisibleTo(id: string): AgentRef[];
	/** Whether a ref's claimed running state is corroborated by its attached live session's open run. */
	isRunning(ref: AgentRef): boolean;
	/** Mirror a session's run-state notifications into ref `id`; returns the unsubscribe function. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void;
	/** Apply an authoritative title observation without changing the agent's launch name. */
	setSessionTitle(id: string, title: string | undefined, expected?: AgentRefExpectation): boolean;
	/** Reuse the executor's clock when it knows the start of this native run. */
	markRunStarted(id: string, startedAt: number, expected?: AgentRefExpectation): boolean;
	/** Keep observed session titles current; returns the unsubscribe function. */
	syncSessionTitle(id: string, session: AgentSession): () => void;
	/**
	 * Update an owned external projection. Main-thread only: Supervisor jobs belong to a
	 * top-level session, so a worker proxy never projects external executions.
	 */
	updateExternal?(id: string, execution: ExternalAgentExecution, status: AgentStatus, expected: AgentRef): boolean;
	/** Subscribe to registry events; returns the unsubscribe function. */
	onChange(listener: RegistryListener): () => void;
}

export class AgentRegistry implements AgentRegistryApi {
	static #global: AgentRegistryApi | undefined;
	#lastProjectMove?: string;

	/** The installed registry; lazily a local {@link AgentRegistry} unless a worker installed a proxy. */
	static global(): AgentRegistryApi {
		if (!AgentRegistry.#global) {
			AgentRegistry.#global = new AgentRegistry();
		}
		return AgentRegistry.#global;
	}

	/** Install the process-global registry. Worker bootstrap only. */
	static installGlobal(registry: AgentRegistryApi): void {
		AgentRegistry.#global = registry;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		AgentRegistry.#global = new AgentRegistry();
	}

	readonly #refs = new Map<string, AgentRef>();
	/** {@link list}'s snapshot until a ref is added or removed. */
	#snapshot: readonly AgentRef[] | undefined;
	readonly #listeners = new Set<RegistryListener>();
	#externalResolver?: (id: string) => AgentRef | undefined;
	/** Last generation minted for a ref object of this registry. */
	#generation = 0;
	/** Launch reservations: the token of the launch holding each reserved id. */
	readonly #launches = new Map<string, string>();
	/** Which of these agents are blocked until others finish. */
	readonly awaits: AgentAwaitsApi = new AgentAwaits();

	/** Resolve virtual peers on demand without registration events or persistence. */
	setExternalResolver(resolver: ((id: string) => AgentRef | undefined) | undefined): void {
		this.#externalResolver = resolver;
	}

	#matchesExpected(ref: AgentRef, expected?: AgentRefExpectation): boolean {
		return expected === undefined || ref === expected || ref.session === expected;
	}

	#rejectStatusUpdate(id: string, status: AgentStatus, reason: string): false {
		logger.debug("Agent registry status update rejected", { id, status, reason });
		return false;
	}

	register(input: RegisterInput): AgentRef {
		if (input.kind === "external" && (input.session !== null || !input.execution)) {
			throw new Error("External executions require execution metadata and no local session");
		}
		const now = Date.now();
		const ref: AgentRef = {
			id: input.id,
			generation: ++this.#generation,
			displayName: input.displayName,
			sessionTitle: input.sessionTitle,
			peer: input.peer,
			kind: input.kind,
			parentId: input.parentId,
			parentSessionId: input.parentSessionId,
			rootSessionId: input.rootSessionId,
			execution: input.execution,
			external: input.external,
			deliverExternal: input.deliverExternal,
			parentSessionKey: input.parentSessionKey,
			status: input.status ?? "running",
			session: input.session,
			sessionFile: input.sessionFile ?? null,
			createdAt: input.createdAt ?? now,
			lastActivity: input.lastActivity ?? now,
			activity: input.activity,
			history: input.history,
			lifecycle: input.lifecycle,
			...(input.runsElsewhere ? { runsElsewhere: true as const } : {}),
		};
		setTranscriptStorage(ref, input.sessionStorage ?? localTranscriptStorage(input.session));
		Object.defineProperty(ref, kMintedRef, { value: true });
		this.#refs.set(ref.id, ref);
		this.#snapshot = undefined;
		// Name colours follow arrival order; a re-registered or restored ref keeps its original `createdAt`.
		if (ref.kind === "sub" || ref.kind === "external") noteAgentArrival(this);
		this.#emit({ type: "registered", ref });
		return ref;
	}

	/**
	 * Register a new id only when it is absent, or reuse the exact detached
	 * `parked` ref a revival was authorized to revive. A missing, replaced, or
	 * terminal expected ref is a failed CAS: delayed revivers must never claim an
	 * id after its prior generation disappeared or was hard-killed.
	 */
	registerIfAvailable(input: RegisterInput, expected: AgentRef | null): AgentRef | undefined {
		const current = this.#refs.get(input.id);
		if (expected === null) return current ? undefined : this.register(input);
		return current === expected && current.status === "parked" && !current.session ? current : undefined;
	}

	reserveLaunch(id: string, token?: string): string | undefined {
		const held = this.#launches.get(id);
		if (token !== undefined) return held === token ? token : undefined;
		if (held !== undefined) return undefined;
		const current = this.#refs.get(id);
		if (current && (current.status !== "parked" || current.session)) return undefined;
		const reserved = crypto.randomUUID();
		this.#launches.set(id, reserved);
		return reserved;
	}

	releaseLaunch(id: string, token: string): void {
		if (this.#launches.get(id) === token) this.#launches.delete(id);
	}

	/**
	 * Start a fresh `parked` generation for a killed (`aborted`, detached) ref so
	 * {@link AgentLifecycleManager.ensureLive} can rebuild it from its transcript.
	 * The killed ref object is retired, not mutated, so delayed work bound to it
	 * still fails every expected-ref check. Returns undefined when `expected` is
	 * no longer this id's detached tombstone.
	 */
	reopen(id: string, expected: AgentRef): AgentRef | undefined {
		const current = this.#refs.get(id);
		if (current !== expected || current.status !== "aborted" || current.session) return undefined;
		return this.register({
			id,
			displayName: current.displayName,
			kind: current.kind,
			parentId: current.parentId,
			parentSessionKey: current.parentSessionKey,
			session: null,
			sessionFile: current.sessionFile,
			sessionStorage: agentTranscriptStorage(current),
			status: "parked",
			createdAt: current.createdAt,
			history: current.history,
		});
	}

	/** File identity and history survive relocation; don't detach/re-register the agent or reset its spend. */
	adoptProjectPaths(token: string, paths: readonly ProjectPathMove[]): void {
		if (token === this.#lastProjectMove) return;
		const map = (value: string): string => remapMovePath(value, paths);
		for (const ref of this.#refs.values()) {
			const file = ref.sessionFile && map(ref.sessionFile);
			const history = ref.history;
			const output = history?.outputPath && map(history.outputPath);
			const patch = history?.patchPath && map(history.patchPath);
			const nested = history?.nestedPatchPaths;
			if (
				file === ref.sessionFile &&
				output === history?.outputPath &&
				patch === history?.patchPath &&
				!nested?.some(p => map(p) !== p)
			)
				continue;
			ref.sessionFile = file;
			if (history)
				ref.history = { ...history, outputPath: output, patchPath: patch, nestedPatchPaths: nested?.map(map) };
			this.#emit({ type: "metadata_changed", ref });
		}
		this.#lastProjectMove = token;
	}

	/** Attach transcript-derived identity and telemetry without changing lifecycle state. */
	setHistory(id: string, history: AgentHistorySummary, expectedSessionFile?: string): boolean {
		const ref = this.#refs.get(id);
		if (!ref || (expectedSessionFile !== undefined && ref.sessionFile !== expectedSessionFile)) return false;
		const definedHistory = Object.fromEntries(
			Object.entries(history).filter(([, value]) => value !== undefined),
		) as AgentHistorySummary;
		const previousDirectCost = ref.history?.directCost;
		const incomingDirectCost = definedHistory.directCost;
		// Both writes are cumulative snapshots of this exact transcript. A delayed
		// scan must not replace a newer park-time snapshot; unscoped updates retain
		// their normal last-write semantics.
		if (
			expectedSessionFile !== undefined &&
			typeof previousDirectCost === "number" &&
			Number.isFinite(previousDirectCost) &&
			previousDirectCost >= 0 &&
			typeof incomingDirectCost === "number" &&
			Number.isFinite(incomingDirectCost) &&
			incomingDirectCost >= 0
		) {
			definedHistory.directCost = Math.max(previousDirectCost, incomingDirectCost);
		}
		const previousAiu = ref.history?.directAiu;
		const incomingAiu = definedHistory.directAiu;
		if (expectedSessionFile !== undefined && previousAiu && incomingAiu) {
			definedHistory.directAiu = {
				nano: Math.max(previousAiu.nano, incomingAiu.nano),
				unknownCalls: Math.max(previousAiu.unknownCalls, incomingAiu.unknownCalls),
			};
		}
		// Every empty grant list, a worker's copy included, becomes the one shared array.
		if (definedHistory.mcpToolGrants?.length === 0) definedHistory.mcpToolGrants = NO_MCP_TOOL_GRANTS;
		ref.history = { ...ref.history, ...definedHistory };
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/** Apply an authoritative title observation without changing the agent's launch name. */
	setSessionTitle(id: string, title: string | undefined, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		const sessionTitle = title?.trim() ? title : undefined;
		if (ref.sessionTitle === sessionTitle) return true;
		ref.sessionTitle = sessionTitle;
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/** Reuse the executor's clock when it knows the start of this native run. */
	markRunStarted(id: string, startedAt: number, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (
			!ref ||
			ref.kind === "external" ||
			ref.status !== "running" ||
			!Number.isFinite(startedAt) ||
			!this.#matchesExpected(ref, expected)
		)
			return false;
		if (ref.lifecycle?.startedAt === startedAt) return true;
		ref.lifecycle = { startedAt };
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	/** Update an owned external projection without manufacturing a live session. */
	updateExternal(id: string, execution: ExternalAgentExecution, status: AgentStatus, expected: AgentRef): boolean {
		const ref = this.#refs.get(id);
		if (ref !== expected || ref.kind !== "external" || (ref.status === "aborted" && status !== "aborted"))
			return false;
		// A running execution's poll is its heartbeat. Once the backend reports it settled,
		// re-reading the same observation (e.g. while the result drains) is not activity.
		const active = execution.status === "running" || executionObservationChanged(ref.execution, execution);
		ref.execution = execution;
		ref.sessionTitle = execution.sessionTitle;
		ref.history = { ...ref.history, agent: execution.backend, resolvedModel: execution.model };
		if (!this.setStatus(id, status, ref)) return false;
		if (active) ref.lastActivity = Date.now();
		this.#emit({ type: "metadata_changed", ref });
		return true;
	}

	setStatus(id: string, status: AgentStatus, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref) return this.#rejectStatusUpdate(id, status, "missing-ref");
		if (!this.#matchesExpected(ref, expected)) {
			return this.#rejectStatusUpdate(id, status, "session-ownership-changed");
		}
		// `aborted` is terminal for its generation: delayed progress/revival work
		// from the killed ref must never transition it back to a live status. A
		// deliberate revival goes through `reopen`, which mints a new ref.
		if (ref.status === "aborted") {
			return status === "aborted" || this.#rejectStatusUpdate(id, status, "aborted-is-terminal");
		}
		if (ref.status === status) return true;
		const leftRunning = ref.status === "running";
		ref.status = status;
		// Activity describes current work; it is meaningless once the agent
		// leaves `running`, so drop it to avoid showing stale work in rosters.
		if (status !== "running") ref.activity = undefined;
		ref.lastActivity = Date.now();
		if (status === "running") {
			// Milestones are run-scoped. A ref reused by a follow-up or wake
			// turn must not carry the previous run's response/acceptance into
			// the new run, or a later yield-less turn would look accepted.
			ref.lifecycle = ref.kind === "external" ? undefined : { startedAt: ref.lastActivity };
		} else if (leftRunning) {
			ref.lifecycle = { ...ref.lifecycle, terminalAt: ref.lastActivity };
		}
		this.#emit({ type: "status_changed", ref });
		return true;
	}

	/**
	 * Record that this agent's run produced and handed over its final result,
	 * and terminalize the ref when its session's run is closed. Acceptance is
	 * the executor's run boundary: the result is settled, so a ref still
	 * `running` with no open run is a missed terminal transition the parent's
	 * `wait` would otherwise keep blocking on. A ref whose session still has a
	 * run open (a wake turn started at the boundary, or the run is paused on
	 * background work) stays `running`; the run's own end reports `idle`, and
	 * {@link staleAcceptedRuns} surfaces it if that never comes.
	 *
	 * Milestones are run-scoped: `responseAt` is the CURRENT call's response
	 * time (never a previous run's, which {@link setStatus} cleared when the
	 * ref re-entered `running`).
	 *
	 * Returns false when the id is gone, aborted, or no longer owned by
	 * `expected`; those cases must not stamp a newer generation.
	 */
	markResultAccepted(id: string, expected?: AgentRefExpectation, responseAt?: number): boolean {
		const ref = this.#refs.get(id);
		if (!ref || ref.status === "aborted" || !this.#matchesExpected(ref, expected)) return false;
		const now = Date.now();
		ref.lifecycle = {
			...ref.lifecycle,
			responseAt: responseAt ?? now,
			acceptedAt: now,
		};
		if (ref.status === "running" && !this.isRunning(ref)) {
			this.setStatus(id, "idle", ref);
		} else {
			this.#emit({ type: "metadata_changed", ref });
		}
		return true;
	}

	/**
	 * Accepted-but-running refs: the run's final result was handed over but the
	 * ref never left `running`, and its session has no run open. This is the lifecycle
	 * leak the `proc://` running-agents roster reports so the parent can cancel it
	 * instead of waiting on a run that already finished.
	 */
	staleAcceptedRuns(): AgentRef[] {
		return this.list().filter(
			ref => ref.status === "running" && ref.lifecycle?.acceptedAt !== undefined && !this.isRunning(ref),
		);
	}

	/**
	 * Record a short activity gist for the work-aware roster. Display-only and
	 * read on demand (`irc list`, peer roster), so it emits no event — keeping
	 * the per-tool-call update rate off the registry listener path (same as
	 * `attachSession`, which also bumps `lastActivity` without emitting). Only a
	 * `running` agent has current work: a heartbeat for any other status is
	 * dropped, so a late progress flush can't resurrect activity on a ref that
	 * `setStatus` just cleared. Every running heartbeat refreshes `lastActivity`
	 * — even when the gist text is unchanged — so the roster's "active … ago" and
	 * recency sort track real work, not just the last status change.
	 * The gist is normalized to one bounded line (`oneLineLabel`) so model-derived
	 * intent text can neither break the roster nor smuggle terminal escapes —
	 * every caller is safe without sanitizing at its own call site.
	 */
	setActivity(id: string, activity: string, expected?: AgentRefExpectation): void {
		const ref = this.#refs.get(id);
		if (!ref || ref.status !== "running" || !this.#matchesExpected(ref, expected)) return;
		const gist = oneLineLabel(activity);
		ref.lastActivity = Date.now();
		if (ref.activity === gist) return;
		ref.activity = gist;
	}

	attachSession(
		id: string,
		session: AgentSessionHandle,
		sessionFile?: string | null,
		expected?: AgentRefExpectation,
	): boolean {
		const ref = this.#refs.get(id);
		// Never attach a late-created session to a hard-killed tombstone. This
		// closes the race between a parked reviver claiming the ref and finishing
		// createAgentSession after an explicit kill.
		if (!ref || ref.kind === "external" || ref.status === "aborted" || !this.#matchesExpected(ref, expected))
			return false;
		ref.session = session;
		if (isLocalAgentSession(session)) setTranscriptStorage(ref, localTranscriptStorage(session));
		if (sessionFile !== undefined) {
			// A replacement transcript starts a new cumulative-cost identity.
			if (
				ref.sessionFile !== sessionFile &&
				(ref.history?.directCost !== undefined || ref.history?.directAiu !== undefined)
			) {
				ref.history = { ...ref.history, directCost: undefined, directAiu: undefined };
			}
			ref.sessionFile = sessionFile;
		}
		ref.lastActivity = Date.now();
		return true;
	}

	detachSession(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		ref.session = null;
		return true;
	}

	unregister(id: string, expected?: AgentRefExpectation): boolean {
		const ref = this.#refs.get(id);
		if (!ref || !this.#matchesExpected(ref, expected)) return false;
		this.#refs.delete(id);
		this.#snapshot = undefined;
		this.#emit({ type: "removed", ref });
		return true;
	}

	get(id: string): AgentRef | undefined {
		return (
			this.#refs.get(id) ??
			(this.#externalResolver ? this.#externalResolver(id) : resolveSupervisorPeer(id, findScopedSettings()))
		);
	}

	list(): readonly AgentRef[] {
		this.#snapshot ??= Object.freeze([...this.#refs.values()]);
		return this.#snapshot;
	}

	/**
	 * Returns every alive agent (running | idle) except the caller. Advisor refs
	 * are observability-only transcripts, never peers, so they are excluded, and
	 * so is an external agent whose execution ended: it takes no more messages.
	 * Flat namespace: every other agent is visible.
	 */
	listVisibleTo(id: string): AgentRef[] {
		const callerRootSessionId = this.#supervisorRootSessionId(id);
		return this.list().filter(
			ref =>
				ref.id !== id &&
				ref.kind !== "advisor" &&
				(ref.kind !== "external" ||
					(ref.rootSessionId !== undefined &&
						ref.rootSessionId === callerRootSessionId &&
						(ref.execution?.status === undefined || ref.execution.status === "running"))) &&
				(ref.status === "running" || ref.status === "idle"),
		);
	}

	/**
	 * Supervisor root of `id`: its own session's, else the nearest ancestor's. A subagent homed
	 * on a worker thread holds no Supervisor jobs of its own, so its ancestors answer for it.
	 */
	#supervisorRootSessionId(id: string): string | undefined {
		const visited = new Set<string>();
		let ref = this.#refs.get(id);
		while (ref && !visited.has(ref.id)) {
			visited.add(ref.id);
			const jobs = sessionSupervisorJobs(ref.session);
			if (jobs) return jobs.rootSessionId;
			ref = ref.parentId ? this.#refs.get(ref.parentId) : undefined;
		}
		return undefined;
	}

	/**
	 * External running state is backend-reported; native state is corroborated by a live session:
	 * its run is open, streaming or paused until a job, child or peer message resumes it.
	 */
	isRunning(ref: AgentRef): boolean {
		if (ref.status !== "running") return false;
		if (ref.kind === "external") return ref.execution !== undefined;
		// An agent run elsewhere has no local session to corroborate; its extension keeps `status` true.
		return ref.runsElsewhere === true || ref.session?.runStartedAt !== undefined;
	}

	/** Mirror a session's authoritative run-state notifications into its owned registry ref. */
	syncSessionStatus(id: string, session: AgentSessionHandle): () => void {
		const unsubscribe = session.subscribeRunState(status => {
			this.setStatus(id, status, session);
			if (status === "running" && this.#refs.get(id)?.lifecycle?.startedAt === undefined) {
				this.markRunStarted(id, Date.now(), session);
			}
		});
		return unsubscribe;
	}

	/** Keep observed session titles current without conflating them with launch names. */
	syncSessionTitle(id: string, session: AgentSession): () => void {
		const sync = () => this.setSessionTitle(id, session.sessionManager.getSessionName(), session);
		sync();
		return session.sessionManager.onSessionNameChanged(sync);
	}

	onChange(listener: RegistryListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(event: RegistryEvent): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				// listeners must not break the dispatch loop
			}
		}
	}
}
