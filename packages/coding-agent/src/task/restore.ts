/**
 * `omp --restore`: a session goes on with what its last process left unfinished when
 * it ended ({@link restoreSession}): the turn it was in
 * ({@link AgentSession.restoreInterruptedTurn}) and the subagents it was running.
 *
 * The parent's latest activation before this restore limits recovery to
 * subagents active since that boundary, including revivals registered before
 * a second crash; older interrupted work is not restarted.
 * Every persisted subagent transcript under the session ({@link collectSubSessions})
 * that its process left mid-turn ({@link hasRestorableTurn}), was not killed (no
 * tombstone) and can be revived (a `session_init` contract, not isolated) runs one
 * more monitored turn as a background job of its parent: the lifecycle reviver
 * rebuilds it from its transcript, {@link runSubagentFollowUpTurn} goes on with the
 * cut-off turn and drives it to `yield` (then through the steps a stepped run had not
 * sent yet), and the parent receives the result as the
 * ordinary `async-result` of a job with the subagent's id, the id its first run's
 * job had, so a parent waiting on that job finds it again. A parent whose own
 * restored turn was cut off in the `task` call that spawned such subagents does not
 * replay that call ({@link ContinuingSubagents}): it would spawn them a second time.
 *
 * `/restart` relaunches with `--restore` after a teardown that cuts every running
 * turn off as a process exit does, so a restart and a crash go on the same way.
 */
import * as path from "node:path";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import { AsyncJobError, type AsyncJobManagerApi } from "../async";
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { type AgentRef, AgentRegistry, agentTranscriptStorage } from "../registry/agent-registry";
import { ensurePersistedRoster } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import {
	type ContinuingSubagents,
	hasRestorableTurn,
	SESSION_ACTIVATION_CUSTOM_TYPE,
} from "../session/exit-diagnostics";
import type { PersistedSessionInit, SessionEntry } from "../session/session-entries";
import { extractSessionInit } from "../session/session-manager";
import { customSessionStorage } from "../session/session-storage";
import { collectSubSessions } from "../session/sub-sessions";
import type { EventBus } from "../utils/event-bus";
import { runSubagentFollowUpTurn, softRequestBudgetFor } from "./executor";
import { persistedAgentDefinition, persistedAgentName } from "./persisted-revive";
import { readStepProgress } from "./steps";
import { formatTaskResultSummary } from "./result-summary";
import { cfgTaskMaxRuntimeMs } from "./settings";
import { buildWorkPoolOutputSchema } from "./workpool-yield";
import { pendingQuotaPause, type QuotaPause } from "./quota-recovery";

const SUBAGENT_REACTIVATION_CUSTOM_TYPE = "subagent_reactivation";

function previousActivation(entries: readonly SessionEntry[]): { start: number; reactivated: Set<string> } | undefined {
	let current = false;
	const reactivated = new Set<string>();
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "custom") continue;
		if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) {
			if (!current) {
				current = true;
				continue;
			}
			const start = Date.parse(entry.timestamp);
			return Number.isFinite(start) ? { start, reactivated } : undefined;
		}
		if (current && entry.customType === SUBAGENT_REACTIVATION_CUSTOM_TYPE && typeof entry.data === "string") {
			reactivated.add(entry.data);
		}
	}
	return undefined;
}

function lastMessageTime(entries: readonly SessionEntry[]): number | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const entry = entries[index]!;
		if (entry.type !== "message") continue;
		const timestamp = Date.parse(entry.timestamp);
		return Number.isFinite(timestamp) ? timestamp : undefined;
	}
	return undefined;
}

/** Where restored subagents' lifecycle and progress frames go, as a live run's do. */
export interface RestoreOptions {
	eventBus?: EventBus;
	subagentEventBus?: EventBus;
}

/** What `omp --restore` went on with. */
export interface RestoreOutcome {
	/** The session's own interrupted turn goes on. */
	turn: boolean;
	/** Ids of the subagents that go on with theirs, parents before their children. */
	subagents: string[];
}

/**
 * Has `session` go on with what its last process left unfinished: its subagents'
 * interrupted turns, each as a background job of its parent (registered first, so
 * a resumed turn waiting on such a job finds it), then its own interrupted turn.
 */
export async function restoreSession(session: AgentSession, options: RestoreOptions = {}): Promise<RestoreOutcome> {
	const manager = session.asyncJobManager;
	let revivals: Revival[] = [];
	if (manager) {
		revivals = await findRevivals(session);
		// Persist ownership before launching any revival: its transcript may remain
		// unchanged if the process dies inside ensureLive or restoreInterruptedTurn.
		for (const { id } of revivals) session.sessionManager.appendCustomEntry(SUBAGENT_REACTIVATION_CUSTOM_TYPE, id);
		if (revivals.length > 0) await session.sessionManager.flush();
		// Register the batch without yielding: a job admitted earlier would otherwise
		// leave its queued state and claim a slot before the rest are registered.
		for (const revival of revivals) startRevival(session, manager, revival, revivals, options);
	}
	if (revivals.length > 0) logger.info("Restored interrupted subagents", { ids: revivals.map(r => r.id) });
	const turn = await session.restoreInterruptedTurn(continuingOf(MAIN_AGENT_ID, revivals));
	return { turn, subagents: revivals.map(revival => revival.id) };
}

/** A subagent its last process left mid-turn that can go on. */
interface Revival {
	id: string;
	ref: AgentRef;
	sessionFile: string;
	init: PersistedSessionInit;
	entries: readonly SessionEntry[];
	/** The quota pause it was waiting in, when it owes a retry instead of an interrupted turn. */
	quotaPause?: QuotaPause;
}

/** The revivals `ownerId` spawned, keyed by its spawning call. */
function continuingOf(ownerId: string, revivals: readonly Revival[]): ContinuingSubagents {
	const calls: Record<string, string[]> = {};
	for (const { id, ref, init } of revivals) {
		if ((ref.parentId ?? MAIN_AGENT_ID) !== ownerId || !init.parentToolCallId) continue;
		(calls[init.parentToolCallId] ??= []).push(id);
	}
	return calls;
}

/** Restore live parent authority before a descendant revives, without waiting for the parent's turn. */
async function ensureParentsLive(id: string): Promise<void> {
	const parentId = AgentRegistry.global().get(id)?.parentId;
	if (!parentId || parentId === MAIN_AGENT_ID) return;
	await ensureParentsLive(parentId);
	await AgentLifecycleManager.global().ensureLive(parentId);
}

/**
 * Every subagent of `session` that its last process left mid-turn and that can go on
 * (see the module docs), parents before their children. None for a session without a file.
 */
async function findRevivals(session: AgentSession): Promise<Revival[]> {
	const sessionFile = session.sessionManager.getSessionFile();
	if (!sessionFile) return [];
	const previous = previousActivation(session.sessionManager.getEntries());
	if (previous === undefined) {
		logger.debug("Previous session activation unknown; subagents not restored");
		return [];
	}
	const registry = AgentRegistry.global();
	const storage = customSessionStorage(session.sessionManager.getStorage?.());
	await ensurePersistedRoster(registry, sessionFile, storage);
	const subSessions = await collectSubSessions(sessionFile, {
		storage,
		onUnreadable: key => logger.warn("Subagent transcript unreadable; not restored", { key }),
	});
	// Parents first: a child's result is delivered to its parent's session.
	const keys = Object.keys(subSessions).sort((a, b) => a.split("/").length - b.split("/").length);
	const revivals: Revival[] = [];
	for (const key of keys) {
		const sub = subSessions[key]!;
		// A pending quota pause is a failed tail the run still owes one retry once the reset passes.
		const quotaPause = pendingQuotaPause(sub.entries);
		if (sub.aborted || !(quotaPause || hasRestorableTurn(sub.entries))) continue;
		// Its run's wall-clock cap would stop it before the retry could go out: never continued.
		if (quotaPause?.deadlineMs !== undefined && quotaPause.deadlineMs <= Math.max(Date.now(), quotaPause.resetAtMs)) {
			continue;
		}
		const lastMessage = lastMessageTime(sub.entries);
		if (lastMessage === undefined || (lastMessage <= previous.start && !previous.reactivated.has(sub.agentId))) {
			continue;
		}
		const id = sub.agentId;
		const ref = registry.get(id);
		const init = extractSessionInit(sub.entries);
		const expectedFile = path.resolve(sessionFile.slice(0, -6), `${key}.jsonl`);
		if (
			!ref?.sessionFile ||
			ref.kind !== "sub" ||
			agentTranscriptStorage(ref) !== storage ||
			path.resolve(ref.sessionFile) !== expectedFile ||
			!init ||
			init.isolated
		) {
			logger.debug("Interrupted subagent cannot be revived; not restored", { id });
			continue;
		}
		revivals.push({ id, ref, sessionFile: ref.sessionFile, init, entries: sub.entries, quotaPause });
	}
	return revivals;
}

/**
 * Register `revival`'s interrupted turn as a background job of its parent, telling it
 * which of its own children in `revivals` go on beside it.
 */
function startRevival(
	session: AgentSession,
	manager: AsyncJobManagerApi,
	revival: Revival,
	revivals: readonly Revival[],
	options: RestoreOptions,
): void {
	const { id, ref, sessionFile, init, quotaPause } = revival;
	const agentName = persistedAgentName(ref.displayName, init);
	const steps = readStepProgress(revival.entries);
	const continuing = continuingOf(id, revivals);
	manager.register(
		"task",
		id,
		async ({ signal, markRunning, suspendRunning, resumeRunning }) => {
			// Queued registration admits the whole interrupted batch before any
			// execution slots are claimed. Parent revival is the admission
			// boundary for descendants, not completion of the parent's job.
			await untilAborted(signal, () => ensureParentsLive(id));
			markRunning();
			const result = await runSubagentFollowUpTurn({
				id,
				agent: persistedAgentDefinition(ref.displayName, init),
				modelRole: init.modelRole,
				selectionTier: init.selectionTier,
				message: init.task,
				restore: true,
				continuing,
				steps,
				workPoolYieldItems: init.workPoolYieldItems,
				// A workpool worker's `session_init` keeps its first batch's keyed schema; the batch
				// it was cut off in is the one its items name, and its yields are keyed to those.
				outputSchema: init.workPoolYieldItems
					? buildWorkPoolOutputSchema(init.workPoolYieldItems)
					: init.outputSchema,
				outputSchemaMode: init.outputSchemaMode,
				signal,
				eventBus: options.eventBus,
				subagentEventBus: options.subagentEventBus,
				artifactsDir: path.dirname(sessionFile),
				maxRuntimeMs: revivalRuntimeMs(cfgTaskMaxRuntimeMs.get(session.settings), quotaPause),
				// The drive gives the running slot back while it waits for the reset and queues for it again.
				executionSlot: { release: suspendRunning, reacquire: wait => untilAborted(wait, resumeRunning) },
				...softRequestBudgetFor(agentName, session.settings),
			});
			const text = formatTaskResultSummary(result, { totalDurationMs: result.durationMs });
			const structuredOutput = result.structuredOutput;
			if (result.aborted || result.exitCode !== 0 || result.error !== undefined) {
				throw new AsyncJobError(text, structuredOutput);
			}
			return structuredOutput ? { text, structured: structuredOutput } : text;
		},
		{ id, agentId: id, ownerId: ref.parentId, queued: true },
	);
}

/** A revival's wall-clock cap: what is left of the deadline a quota pause recorded, never more than `configured`. */
function revivalRuntimeMs(configured: number, quotaPause: QuotaPause | undefined): number {
	if (quotaPause?.deadlineMs === undefined) return configured;
	const remaining = Math.max(1, quotaPause.deadlineMs - Date.now());
	return configured > 0 ? Math.min(configured, remaining) : remaining;
}
