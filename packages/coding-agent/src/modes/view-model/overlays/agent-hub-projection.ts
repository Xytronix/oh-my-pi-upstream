import type { AgentPeerMetadata } from "@oh-my-pi/pi-ai";
import { sanitizeDisplayLabel, sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import {
	type AgentMetricsSummary,
	type AgentRecordLike,
	type AgentStatus,
	type ExternalAgentExecution,
	MAIN_AGENT_ID,
} from "../../../registry/agent-hub-types";
import type { ObservableSession } from "../../../task/session-observer-registry";
import { type AiuTotals, addCallAiu, callAiu } from "../../../session/aiu-billing";

export type AgentMetrics = AgentMetricsSummary;

export interface AgentCostSnapshot {
	cost: number | undefined;
	/** Own-session AI credits beside `cost`; absent when the source carries none. */
	aiu?: AiuTotals;
}

export interface AggregateMetrics extends AgentMetrics {
	reportedAgents: number;
	/** Rows whose duration is an observer-measured active runtime. */
	activeDurationAgents: number;
	/**
	 * Of those, rows executing now: their summed time keeps advancing with the clock
	 * from the moment the aggregate was measured, exactly as each live row does.
	 */
	liveDurationAgents: number;
}

function finiteMetric(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Longest name/title kept in a presentation snapshot; renderers still fit their own width. */
const PRESENTATION_LABEL_MAX = 120;

function presentationLabel(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const line = sanitizeDisplayLabel(value);
	if (!line) return undefined;
	const chars = [...line];
	return chars.length > PRESENTATION_LABEL_MAX ? `${chars.slice(0, PRESENTATION_LABEL_MAX - 1).join("")}…` : line;
}

type PresentationRecord = Pick<AgentRecordLike, "id" | "displayName" | "kind" | "sessionTitle" | "peer" | "execution">;

/**
 * Display identity of a roster record: readable name and observed session title,
 * each present only when it says something the stable id does not, plus the route.
 * A native record's known `displayName` (often its specialist, e.g. `scout`) is kept
 * as its label; it is not instance identity, so native views lead with the id.
 * Presentation only: the record id stays the address and selection key.
 */
export function agentPresentation(ref: PresentationRecord): AgentPeerMetadata {
	const id = sanitizeDisplaySingleLine(ref.id);
	const rawName = presentationLabel(ref.execution?.name || ref.peer?.name || ref.displayName);
	const name = rawName && rawName.toLowerCase() !== id.toLowerCase() ? rawName : undefined;
	const rawTitle = presentationLabel(ref.sessionTitle || ref.execution?.sessionTitle || ref.peer?.title);
	const title = rawTitle && rawTitle !== id && rawTitle !== name ? rawTitle : undefined;
	// An extension's external agent runs on its own backend, not through Supervisor.
	const route: AgentPeerMetadata["route"] =
		ref.execution?.backend === "supervisor"
			? "supervisor"
			: (ref.peer?.route ?? (ref.kind === "external" ? undefined : "omp"));
	return { ...(name ? { name } : {}), ...(title ? { title } : {}), ...(route ? { route } : {}) };
}

/** Whether a record's stable id is the more meaningful handle than its display label. */
export function leadsWithId(ref: Pick<AgentRecordLike, "kind" | "execution" | "peer">): boolean {
	return !ref.execution && !ref.peer && ref.kind !== "external";
}

/**
 * Whether `createdAt`/`lastActivity` describe the agent itself. A virtual external
 * endpoint with no execution (configured webhook, lazily addressed peer) only carries
 * local resolver timestamps, which are not heartbeats, run times or activity.
 */
export function hasObservedActivity(ref: Pick<AgentRecordLike, "kind" | "execution">): boolean {
	return ref.kind !== "external" || ref.execution !== undefined;
}

/** What a row may truthfully say about its execution, separate from registry retention. */
export interface AgentDisplayState {
	/** Short state word(s), e.g. `running`, `done · draining`, `configured`. */
	label: string;
	/** Roster status whose glyph and tone represent {@link label}. */
	status: AgentStatus;
	/** A turn is executing now; only then may elapsed time advance. */
	executing: boolean;
}

const TERMINAL_EXECUTION_STATUS: Readonly<Record<string, AgentStatus>> = {
	done: "idle",
	canceled: "parked",
	error: "aborted",
	timed_out: "aborted",
};

/**
 * Registry status overlaid with the observed backend execution. A Supervisor job the
 * backend reports finished stays `running` in the registry until its result drains;
 * that window reads `done · draining`, never as still executing. A virtual endpoint
 * with no execution observation (configured webhook, lazily addressed peer) claims
 * no liveness at all.
 */
export function agentDisplayState(
	ref: Pick<AgentRecordLike, "status" | "kind" | "peer" | "execution">,
): AgentDisplayState {
	const execution = ref.execution;
	const terminal = execution?.status ? TERMINAL_EXECUTION_STATUS[execution.status] : undefined;
	if (execution && terminal && ref.status === "running") {
		return { label: `${execution.status!.replaceAll("_", " ")} · draining`, status: terminal, executing: false };
	}
	if (!execution && ref.kind === "external" && ref.status !== "aborted") {
		return {
			label: ref.peer?.route === "grok-webhook" ? "configured" : "unobserved",
			status: "parked",
			executing: false,
		};
	}
	return { label: ref.status, status: ref.status, executing: ref.status === "running" };
}

/** Elapsed run time a row shows: `live` values advance with the clock, settled ones never do. */
export interface AgentRuntime {
	ms: number;
	live: boolean;
	/** `active` while executing; settled measurements keep their source's kind. */
	kind: AgentMetrics["durationKind"];
}

function finiteTime(value: number | undefined): value is number {
	return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/**
 * Whether a registry-`running` native record has a turn in flight. Like the registry's
 * `isRunning`, a native claim needs its live session: a released session (`null`) or
 * one that is not streaming never ages. Records read without their session (observer
 * projections) defer to the observer.
 */
function turnInFlight(ref: Pick<AgentRecordLike, "kind"> & { session?: AgentRecordLike["session"] }): boolean {
	if (ref.kind === "external" || ref.session === undefined) return true;
	return ref.session !== null && ref.session.isStreaming !== false;
}

/**
 * Actual run timing for one record. Backend execution boundaries win for external
 * jobs; native rows use the observer's measured duration aged from its frame when
 * that frame belongs to the current run, then the current-run lifecycle. Registration
 * age is never a runtime, and a settled or uncorroborated run keeps a frozen span
 * (or nothing) instead of growing with the clock.
 */
export function agentRuntime(
	ref: Pick<AgentRecordLike, "status" | "kind" | "peer" | "execution" | "lifecycle"> & {
		session?: AgentRecordLike["session"];
	},
	observed: ObservableSession | undefined,
	metrics: AgentMetrics | undefined,
	now = Date.now(),
): AgentRuntime | undefined {
	const state = agentDisplayState(ref);
	const live = state.executing && turnInFlight(ref) && (!observed || observed.status === "active");
	const execution: ExternalAgentExecution | undefined = ref.execution ?? observed?.execution;
	if (execution && finiteTime(execution.startedAt)) {
		if (finiteTime(execution.endedAt) && execution.endedAt >= execution.startedAt) {
			return { ms: execution.endedAt - execution.startedAt, live: false, kind: "span" };
		}
		if (live) return { ms: Math.max(0, now - execution.startedAt), live: true, kind: "active" };
	}
	const measured = metrics && metrics.durationKind !== "unknown" ? finiteMetric(metrics.durationMs) : 0;
	// A wake clears the frame time, so a retained frame without one is the previous run's.
	const progressAt = observed?.progress ? observed.progressAt : undefined;
	if (progressAt !== undefined && (measured > 0 || live)) {
		return live
			? { ms: measured + Math.max(0, now - progressAt), live: true, kind: "active" }
			: { ms: measured, live: false, kind: metrics?.durationKind };
	}
	const lifecycle = ref.lifecycle;
	const startedAt = lifecycle?.startedAt;
	if (!execution && finiteTime(startedAt)) {
		if (live) return { ms: Math.max(0, now - startedAt), live: true, kind: "active" };
		// Settled at its terminal transition, or still claimed `running` past its accepted response.
		const endedAt = lifecycle?.terminalAt ?? lifecycle?.responseAt ?? lifecycle?.acceptedAt;
		if (finiteTime(endedAt) && endedAt >= startedAt) return { ms: endedAt - startedAt, live: false, kind: "span" };
	}
	if (measured > 0 && !live) return { ms: measured, live: false, kind: metrics?.durationKind };
	return undefined;
}

/** {@link metrics} with its duration replaced by the row's actual {@link agentRuntime}. */
export function withRuntime(metrics: AgentMetrics, runtime: AgentRuntime | undefined): AgentMetrics {
	if (!runtime)
		return metrics.durationKind === "unknown" ? metrics : { ...metrics, durationMs: 0, durationKind: "unknown" };
	return { ...metrics, durationMs: runtime.ms, durationKind: runtime.kind };
}

/** Message list a fallback metrics read was taken from; unchanged list ⇒ unchanged metrics. */
interface FallbackReadStamp {
	messages: readonly unknown[];
	length: number;
	last: unknown;
	/** Usage and block count of the last message, which a streaming turn mutates in place. */
	lastShape: string;
	/** Session model, whose context window the context gauge reports. */
	model: unknown;
	contextWindow: number | null | undefined;
}

/** Stamp of each cached fallback read, keyed by the cache entry so it cannot outlive that read. */
const fallbackReadStamps = new WeakMap<object, FallbackReadStamp>();

function lastMessageShape(last: unknown): string {
	if (!last || typeof last !== "object") return "";
	const { usage, content } = last as {
		usage?: { input?: number; output?: number; cacheWrite?: number; cost?: { total?: number } };
		content?: unknown;
	};
	const blocks = Array.isArray(content) ? content.length : -1;
	return `${usage?.input}:${usage?.output}:${usage?.cacheWrite}:${usage?.cost?.total}:${blocks}`;
}

function fallbackReadStamp(session: NonNullable<AgentRecordLike["session"]>): FallbackReadStamp | undefined {
	try {
		const messages = session.agent?.state?.messages;
		if (!Array.isArray(messages)) return undefined;
		const last = messages[messages.length - 1];
		return {
			messages,
			length: messages.length,
			last,
			lastShape: lastMessageShape(last),
			model: session.model,
			contextWindow: session.model?.contextWindow,
		};
	} catch {
		return undefined;
	}
}

/**
 * Whether a cached fallback read still matches the session's message list
 * (append, compaction, rewrite, streaming tail) and model (context window).
 */
function fallbackReadCurrent(entry: object, session: NonNullable<AgentRecordLike["session"]>): boolean {
	const stamp = fallbackReadStamps.get(entry);
	if (!stamp) return false;
	const current = fallbackReadStamp(session);
	return (
		current !== undefined &&
		current.messages === stamp.messages &&
		current.length === stamp.length &&
		current.last === stamp.last &&
		current.lastShape === stamp.lastShape &&
		current.model === stamp.model &&
		current.contextWindow === stamp.contextWindow
	);
}

/** Exact observer usage for one roster entry. */
export function progressMetrics(observed: ObservableSession | undefined): AgentMetrics | undefined {
	const progress = observed?.progress;
	if (!progress) return undefined;
	const { tokens, requests, toolCount: tools, cost, durationMs } = progress;
	if (
		typeof tokens !== "number" ||
		!Number.isFinite(tokens) ||
		typeof requests !== "number" ||
		!Number.isFinite(requests) ||
		typeof tools !== "number" ||
		!Number.isFinite(tools) ||
		typeof cost !== "number" ||
		!Number.isFinite(cost) ||
		typeof durationMs !== "number" ||
		!Number.isFinite(durationMs)
	) {
		return undefined;
	}
	return {
		tokens,
		requests,
		tools,
		cost,
		durationMs,
		durationKind: "active",
		contextTokens:
			typeof progress.contextTokens === "number" && Number.isFinite(progress.contextTokens)
				? progress.contextTokens
				: undefined,
		contextWindow:
			typeof progress.contextWindow === "number" && Number.isFinite(progress.contextWindow)
				? progress.contextWindow
				: undefined,
	};
}

/** Lifetime direct spend from the authoritative session index, excluding task-result child billing. */
function readSessionDirectSpend(session: NonNullable<AgentRecordLike["session"]>): AgentCostSnapshot | undefined {
	try {
		const usage = session.sessionManager?.getUsageStatistics();
		if (
			usage &&
			Number.isFinite(usage.cost) &&
			Number.isFinite(usage.subagentCost) &&
			usage.cost >= usage.subagentCost
		) {
			return {
				cost: usage.cost - usage.subagentCost,
				...(usage.aiuNano === undefined
					? {}
					: { aiu: { nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls ?? 0 } }),
			};
		}
	} catch {
		// A session stopping during render may have already closed its stats host.
	}
	return undefined;
}

/** Lifetime direct cost; see {@link readSessionDirectSpend}. */
function readSessionDirectCost(session: NonNullable<AgentRecordLike["session"]>): number | undefined {
	return readSessionDirectSpend(session)?.cost;
}

/** AI credits of a session's assistant messages, for sessions without a usage index. */
function readMessagesAiu(session: NonNullable<AgentRecordLike["session"]>): AiuTotals | undefined {
	const messages = session.agent?.state?.messages;
	if (!Array.isArray(messages)) return undefined;
	const totals: AiuTotals = { nano: 0, unknownCalls: 0 };
	for (const message of messages) {
		if (message.role === "assistant") addCallAiu(totals, callAiu(message));
	}
	return totals;
}

/**
 * Read direct assistant usage from a live session. SessionStats also includes
 * usage embedded in completed `task` tool results, so using it for a parent
 * row would double-count child rows in the aggregate.
 */
function readSessionMetrics(
	session: NonNullable<AgentRecordLike["session"]>,
	directCost: number | undefined,
): AgentMetrics | undefined {
	try {
		const stats = session.getSessionStats();
		const messages = session.agent?.state?.messages;
		if (!Array.isArray(messages)) {
			return {
				tokens: stats.tokens.input + stats.tokens.output + stats.tokens.cacheWrite,
				requests: stats.assistantMessages,
				tools: stats.toolCalls,
				cost: directCost ?? stats.cost,
				durationMs: 0,
				durationKind: "unknown",
				contextTokens: stats.contextUsage?.tokens,
				contextWindow: stats.contextUsage?.contextWindow,
			};
		}

		let tokens = 0;
		let requests = 0;
		let tools = 0;
		let cost = 0;
		for (const message of messages) {
			if (message.role !== "assistant") continue;
			requests++;
			tokens += message.usage.input + message.usage.output + message.usage.cacheWrite;
			tools += message.content.filter(content => content.type === "toolCall").length;
			cost += message.usage.cost.total;
		}
		return {
			tokens,
			requests,
			tools,
			cost: directCost ?? cost,
			durationMs: 0,
			durationKind: "unknown",
			contextTokens: stats.contextUsage?.tokens,
			contextWindow: stats.contextUsage?.contextWindow,
		};
	} catch {
		// Render-only doubles and sessions being torn down may not expose a
		// complete statistics host. Missing metrics are preferable to a broken hub.
		return undefined;
	}
}

/** Live session used to cache a row's direct assistant usage, including with observer progress. */
export function hubFallbackStatsSession<TRecord extends AgentRecordLike>(
	ref: TRecord,
	observed: ObservableSession | undefined,
): NonNullable<TRecord["session"]> | undefined {
	void observed;
	const session = ref.session;
	return session && typeof session.getSessionStats === "function" ? session : undefined;
}

/**
 * Shared row policy for the Agent Hub and the status-line cost total.
 * Non-cost metrics come from live progress, then persisted history, then the retained
 * snapshot (parked rows only), then the live session. Cost always overlays the cumulative
 * direct-session bill: live, then `history.directCost` (written at park), then retained.
 * Persisted `history.metrics.cost` is a leaf-scoped snapshot, so it never wins.
 */
function projectRowMetrics<TMetrics extends AgentCostSnapshot>(
	ref: AgentRecordLike,
	observed: ObservableSession | undefined,
	live: TMetrics | undefined,
	retained: TMetrics | undefined,
	hasLiveSession: boolean,
): TMetrics | AgentMetrics | undefined {
	const cost = live?.cost ?? ref.history?.directCost ?? retained?.cost;
	const metrics = observed?.progress
		? progressMetrics(observed)
		: (ref.history?.metrics ?? (!hasLiveSession ? retained : undefined) ?? live);
	return metrics && cost !== undefined ? { ...metrics, cost } : metrics;
}

/** Full Agent Hub row metrics; see {@link projectRowMetrics} for source precedence. */
export function hubRowMetrics<TRecord extends AgentRecordLike>(
	ref: TRecord,
	observed: ObservableSession | undefined,
	sessionMetrics: WeakMap<object, { metrics: AgentMetrics | undefined }>,
): AgentMetrics | undefined {
	const session = hubFallbackStatsSession(ref, observed);
	const liveEntry = session ? sessionMetrics.get(session) : undefined;
	const retainedEntry = sessionMetrics.get(ref);
	return projectRowMetrics(ref, observed, liveEntry?.metrics, retainedEntry?.metrics, session !== undefined);
}

/** A subagent tree's spend: dollars and server-reported AI credits. */
export interface AgentTreeSpend {
	cost: number;
	aiu: AiuTotals;
}

/** Cost-only projection for frequent status updates; full roster metrics keep their own cache. */
export function aggregateCost<TRecord extends AgentRecordLike>(args: {
	rows: readonly TRecord[];
	observedById: ReadonlyMap<string, ObservableSession>;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): AgentTreeSpend {
	const total: AgentTreeSpend = { cost: 0, aiu: { nano: 0, unknownCalls: 0 } };
	const countedSessions = new Set<NonNullable<AgentRecordLike["session"]>>();
	for (const ref of args.rows) {
		const observed = args.observedById.get(ref.id);
		const session = hubFallbackStatsSession(ref, observed);
		let cached = session ? args.sessionCosts.get(session) : undefined;
		if (session) {
			const direct = readSessionDirectSpend(session);
			if (direct !== undefined) {
				cached = direct;
				args.sessionCosts.set(session, cached);
			} else if (!cached || !fallbackReadCurrent(cached, session)) {
				const stamp = fallbackReadStamp(session);
				cached = { cost: readSessionMetrics(session, undefined)?.cost, aiu: readMessagesAiu(session) };
				if (stamp) fallbackReadStamps.set(cached, stamp);
				args.sessionCosts.set(session, cached);
			}
			if (cached?.cost !== undefined) args.sessionCosts.set(ref, cached);
		}
		const live = cached?.cost !== undefined ? cached : undefined;
		const retained = args.sessionCosts.get(ref);
		const cost = projectRowMetrics(ref, observed, live, retained, session !== undefined)?.cost;
		// Same precedence as cost: the live session, then the park-time snapshot, then the retained read.
		const aiu = live?.aiu ?? ref.history?.directAiu ?? retained?.aiu;
		if ((cost === undefined && aiu === undefined) || (session && countedSessions.has(session))) continue;
		if (session) countedSessions.add(session);
		total.cost += finiteMetric(cost);
		if (aiu) {
			total.aiu.nano += finiteMetric(aiu.nano);
			total.aiu.unknownCalls += finiteMetric(aiu.unknownCalls);
		}
	}
	return total;
}

export function aggregateMetrics<TRecord extends AgentRecordLike>(args: {
	rows: readonly TRecord[];
	observedById: ReadonlyMap<string, ObservableSession>;
	metricsFor: (ref: TRecord, observed: ObservableSession | undefined) => AgentMetrics | undefined;
	/** Whether a counted row's active duration is a live clock rather than a settled span. */
	isLive?: (ref: TRecord) => boolean;
	fallbackStatsSession: (
		ref: TRecord,
		observed: ObservableSession | undefined,
	) => NonNullable<AgentRecordLike["session"]> | undefined;
	sessionMetrics: WeakMap<object, { metrics: AgentMetrics | undefined }>;
	refreshFallback: boolean;
}): { metrics: AggregateMetrics; hasFallbackLiveSessions: boolean } {
	const total: AggregateMetrics = {
		tokens: 0,
		requests: 0,
		tools: 0,
		cost: 0,
		durationMs: 0,
		durationKind: "active",
		reportedAgents: 0,
		activeDurationAgents: 0,
		liveDurationAgents: 0,
	};
	let hasFallbackLiveSessions = false;
	const countedFallbackSessions = new Set<NonNullable<AgentRecordLike["session"]>>();
	for (const ref of args.rows) {
		const observed = args.observedById.get(ref.id);
		const fallbackSession = args.fallbackStatsSession(ref, observed);
		if (fallbackSession) {
			hasFallbackLiveSessions = true;
			let cached = args.sessionMetrics.get(fallbackSession);
			const directCost = readSessionDirectCost(fallbackSession);
			// Refresh cost independently from the message scan: model_usage entries
			// are cumulative but do not alter the agent's live message list.
			if (!cached || (args.refreshFallback && !fallbackReadCurrent(cached, fallbackSession))) {
				const stamp = fallbackReadStamp(fallbackSession);
				const entry = { metrics: readSessionMetrics(fallbackSession, directCost) };
				if (stamp) fallbackReadStamps.set(entry, stamp);
				args.sessionMetrics.set(fallbackSession, entry);
				cached = entry;
			} else if (cached.metrics && directCost !== undefined) {
				cached.metrics.cost = directCost;
			}
			// Preserve valid direct-session snapshots through parking or a failed teardown read.
			if (cached.metrics) args.sessionMetrics.set(ref, cached);
		}
		const metrics = args.metricsFor(ref, observed);
		if (!metrics || (fallbackSession && countedFallbackSessions.has(fallbackSession))) continue;
		if (fallbackSession) countedFallbackSessions.add(fallbackSession);
		total.reportedAgents++;
		total.tokens += finiteMetric(metrics.tokens);
		total.requests += finiteMetric(metrics.requests);
		total.tools += finiteMetric(metrics.tools);
		total.cost += finiteMetric(metrics.cost);
		if (metrics.durationKind === "active") {
			total.durationMs += finiteMetric(metrics.durationMs);
			total.activeDurationAgents++;
			if (args.isLive?.(ref)) total.liveDurationAgents++;
		}
	}
	return { metrics: total, hasFallbackLiveSessions };
}
