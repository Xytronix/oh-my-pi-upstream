import * as fs from "node:fs";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { AgentHubRemote } from "./view-model/overlays/agent-hub";
import type { WorkerCapability, WorkerView, WorkerViewCapabilities } from "../registry/agent-hub-types";
import { type AgentCostSnapshot, type AgentTreeSpend, aggregateCost } from "./view-model/overlays/agent-hub-projection";
import type { AgentTranscriptEntry, AgentTranscriptSource } from "./view-model/overlays/agent-transcript-viewer";
import type { ObservableSession, SessionObserverRegistry } from "../task/session-observer-registry";
import { AgentActivityIndex } from "../activity";
import { getRoleInfo } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { IrcBus, type IrcBusApi } from "../irc/bus";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, type AgentRegistryApi, MAIN_AGENT_ID } from "../registry/agent-registry";
import { isSessionTreeRef, registerPersistedSubagents } from "../registry/persisted-agents";
import type { SupervisorJobs } from "../registry/supervisor-jobs";
import { type AiuTotals, sessionAiu } from "../session/aiu-billing";
import { type AgentViewSession, isAgentViewSession } from "../session/agent-session-handle";
import { USER_INTERRUPT_LABEL } from "../session/messages";
import type { UsageStatistics } from "../session/session-entries";
import { normalizeAssistantUsage, parseSessionEntries } from "../session/session-loader";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE, isIdleCompactionMarkerInfo } from "../session/compaction/labels";
import { SHAKE_DELTA_TYPE } from "../session/compaction/types";
import { createCompactionMarker } from "../session/transcript/idle-compaction-marker";
import { customMessageEntryMessage } from "../session/transcript/transcript-entry";
import { jobResultOf } from "../session/transcript/tool-execution";
import type { AgentHubProps } from "../ui/overlays/pickers/agent-hub";

/** Filesystem and parser used by local and host-backed transcript viewers. */
export const agentTranscriptSource: AgentTranscriptSource = {
	fs,
	parseEntries: text => {
		const entries: AgentTranscriptEntry[] = [];
		for (const entry of parseSessionEntries(text)) {
			if (entry.type === "message") {
				if (entry.message.role === "assistant") normalizeAssistantUsage(entry.message);
				entries.push(entry);
			} else if (
				entry.type === "compaction" ||
				entry.type === "model_change" ||
				(entry.type === "custom" && jobResultOf(entry))
			) {
				entries.push(entry);
			} else if (
				entry.type === "custom_message" &&
				entry.display !== false &&
				(entry.customType === "handoff" || entry.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE)
			) {
				const message = customMessageEntryMessage(entry);
				if (message) {
					const { id, parentId, timestamp } = entry;
					entries.push({ type: "message", id, parentId, timestamp, message });
				}
			} else if (
				entry.type === "custom" &&
				entry.customType === SHAKE_DELTA_TYPE &&
				isRecord(entry.data) &&
				isIdleCompactionMarkerInfo(entry.data.marker)
			) {
				entries.push({
					type: "message",
					id: entry.id,
					parentId: entry.parentId,
					timestamp: entry.timestamp,
					message: createCompactionMarker(entry.data.marker, entry.timestamp),
				});
			}
		}
		return entries;
	},
};

/** Native roster behavior is unchanged; external children require durable session ownership. */
export function isAgentInSession(
	ref: Pick<AgentRef, "kind" | "parentSessionId" | "rootSessionId">,
	sessionId: string | undefined,
): boolean {
	return (
		ref.kind !== "external" ||
		Boolean(sessionId && (ref.parentSessionId === sessionId || ref.rootSessionId === sessionId))
	);
}

/** Backend adapters share action policy; inspecting a view never activates either backend. */
export function createWorkerView(
	ref: AgentRef,
	registry: AgentRegistryApi,
	lifecycle: () => AgentLifecycleApi,
	attachNative: (session: AgentViewSession) => Promise<void>,
	history: { messages: readonly AgentMessage[] } = { messages: [] },
): WorkerView {
	const current = (): AgentRef => {
		if (registry.get(ref.id) !== ref) throw new Error(`Agent ${ref.id} is no longer available`);
		return ref;
	};
	const capabilities = (): WorkerViewCapabilities => {
		const isCurrent = registry.get(ref.id) === ref;
		if (isCurrent && ref.kind === "external" && ref.external) return ref.external.capabilities;
		const denied: WorkerCapability = {
			available: false,
			reason: !isCurrent
				? `Agent ${ref.id} is no longer available`
				: ref.kind === "external"
					? "Supervisor controls are unavailable"
					: "This transcript is read-only",
		};
		const chat: WorkerCapability = isCurrent && ref.kind === "sub" ? { available: true } : denied;
		return {
			steer: chat,
			followUp: chat,
			images: chat,
			interrupt:
				chat.available && ref.session?.isStreaming
					? chat
					: { available: false, reason: "The worker has no active native turn to interrupt" },
			cancel:
				chat.available && ref.status === "aborted"
					? { available: false, reason: "The worker is already terminated" }
					: chat,
			resume:
				chat.available && (ref.status === "parked" || ref.status === "aborted")
					? chat
					: { available: false, reason: chat.available ? "The worker is already live" : denied.reason },
		};
	};
	const requireAction = (action: keyof WorkerViewCapabilities): void => {
		const capability = capabilities()[action];
		if (!capability.available) throw new Error(capability.reason);
	};
	const nativeSession = async (): Promise<AgentViewSession> => {
		const previous = current();
		const session = await lifecycle().ensureLive(previous.id);
		// Main-thread handles are local sessions or mirrors of worker-homed ones; only those are viewable.
		if (!isAgentViewSession(session)) {
			throw new Error(
				`Agent ${previous.id} is homed on another thread and can only be viewed from the main thread.`,
			);
		}
		const live = registry.get(previous.id);
		if (
			!live ||
			live.status === "aborted" ||
			live.session !== session ||
			(live !== previous &&
				(previous.status !== "aborted" ||
					live.kind !== previous.kind ||
					live.parentId !== previous.parentId ||
					live.sessionFile !== previous.sessionFile ||
					live.createdAt !== previous.createdAt))
		) {
			throw new Error(`Agent ${previous.id} changed before it could be resumed`);
		}
		// ensureLive deliberately replaces a killed ref; only its returned session authorizes that handoff.
		ref = live;
		await attachNative(session);
		if (current().session !== session) throw new Error(`Agent ${ref.id} changed while it was being attached`);
		return session;
	};
	return {
		id: ref.id,
		backend: ref.kind === "external" ? "supervisor" : "native",
		get capabilities() {
			return capabilities();
		},
		get isStreaming() {
			return ref.kind === "external" ? ref.status === "running" : ref.session?.isStreaming === true;
		},
		get messages() {
			return ref.kind === "external"
				? (ref.external?.messages ?? history.messages)
				: (ref.session?.messages ?? history.messages);
		},
		async prompt(text, options) {
			requireAction(options.streamingBehavior);
			if (options.images?.length) requireAction("images");
			if (ref.kind === "external") {
				if (!ref.external) throw new Error("Supervisor controls are unavailable");
				if (options.streamingBehavior === "followUp") await ref.external.followUp(text);
				else await ref.external.steer(text);
			} else {
				const session = await nativeSession();
				if (options.continueTurn) {
					await session.resume();
				} else {
					await session.prompt(text, options);
				}
			}
		},
		async interrupt() {
			requireAction("interrupt");
			const session = current().session;
			if (!session || ref.kind === "external") throw new Error("This worker cannot interrupt an individual turn");
			await session.abort({ reason: USER_INTERRUPT_LABEL });
		},
		async cancel() {
			requireAction("cancel");
			if (ref.kind === "external") await ref.external!.cancel();
			else {
				if (ref.session?.isStreaming) await ref.session.abort({ reason: USER_INTERRUPT_LABEL });
				if (!(await lifecycle().release(ref.id, current(), { tombstone: true }))) {
					throw new Error(`Agent ${ref.id} changed before it could be terminated`);
				}
			}
		},
		async resume(text) {
			requireAction("resume");
			if (ref.kind === "external") return ref.external!.resume(text);
			const session = await nativeSession();
			if (text) await session.prompt(text, { streamingBehavior: "steer" });
			return ref.id;
		},
	};
}

/** Host services the Agent Hub reads (registry, lifecycle, IRC, activity), plus the transcript source its viewer reads. */
export function createAgentHubRuntime(
	options: {
		registry?: AgentRegistryApi;
		lifecycle?: AgentLifecycleApi;
		irc?: IrcBusApi;
		activity?: AgentActivityIndex;
		remote?: AgentHubRemote;
		settings?: Settings;
		sessionFile?: string | null;
		getSessionId?: () => string | undefined;
		supervisorJobs?: SupervisorJobs;
		/** Id of the session whose tree the hub lists; refs whose record names it are in scope. */
		sessionId?: string | null;
	} = {},
): Pick<
	AgentHubProps<AgentRef>,
	| "registry"
	| "inSession"
	| "lifecycle"
	| "irc"
	| "activity"
	| "manageActivityLive"
	| "loadPersisted"
	| "getRoleInfo"
	| "supervisorOwned"
> & { transcript: AgentTranscriptSource } {
	const registry = options.registry ?? AgentRegistry.global();
	const rootSessionFile = options.sessionFile?.endsWith(".jsonl") ? options.sessionFile : undefined;
	const rootSessionId = options.sessionId ?? undefined;
	// Keyed by id and source transcript, not ref identity: reviving a killed copy
	// (`AgentRegistry.reopen`) swaps in a new ref on the same transcript.
	const copied = new Set<string>();
	const copyKey = (ref: { id: string; sessionFile: string | null }): string => `${ref.id}\0${ref.sessionFile}`;
	return {
		registry:
			options.getSessionId && !options.remote
				? {
						list: () => registry.list().filter(ref => isAgentInSession(ref, options.getSessionId!())),
						get: id => {
							const ref = registry.get(id);
							return ref && isAgentInSession(ref, options.getSessionId!()) ? ref : undefined;
						},
						onChange: listener => registry.onChange(listener),
					}
				: registry,
		// Local roster only: a collab guest mirrors the host's registry, whose
		// transcript paths never sit under the guest's replica session. A ref that
		// names this session as its root belongs wherever its transcript lives
		// (a security scan keeps its tree in the security store).
		inSession:
			rootSessionFile && !options.remote
				? ref =>
						(rootSessionId !== undefined && ref.history?.rootSessionId === rootSessionId) ||
						isSessionTreeRef(ref, rootSessionFile) ||
						copied.has(copyKey(ref))
				: undefined,
		lifecycle: () => options.lifecycle ?? AgentLifecycleManager.global(),
		irc: options.irc ?? IrcBus.global(),
		activity: options.activity ?? new AgentActivityIndex({ remote: options.remote }),
		manageActivityLive: !options.activity,
		transcript: agentTranscriptSource,
		loadPersisted: shouldContinue =>
			registerPersistedSubagents(registry, options.sessionFile, {
				shouldContinue,
				onCopiedRef: ref => copied.add(copyKey(ref)),
			}),
		getRoleInfo: options.settings ? role => getRoleInfo(role, options.settings!) : undefined,
		supervisorOwned: options.remote ? undefined : options.supervisorJobs,
	};
}

/**
 * Agent Hub spend (dollars and AI credits) for the main session's subagent tree
 * (descendants included). Excludes the main session's own advisors, which the
 * status line bills separately. With `rootSessionId`, a ref whose record names
 * its main session (`history.rootSessionId`, written at spawn and restore)
 * counts when that is `rootSessionId`, with or without a transcript (a run with
 * no session keeps its subagents' transcripts outside any session tree). Any
 * other ref with a transcript counts only inside `rootSessionFile`'s artifacts
 * tree (the process-global registry keeps earlier sessions' agents); a
 * file-less one counts only while this session's observer tracks it, so
 * without `observers` only transcript-backed refs count.
 */
export function sumSubagentTreeCost(args: {
	refs: readonly AgentRef[];
	observers?: SessionObserverRegistry;
	rootSessionFile: string | undefined;
	/** Id of the main session whose tree is summed; undefined for a subagent's own tree. */
	rootSessionId?: string;
	sessionCosts: WeakMap<object, AgentCostSnapshot>;
}): AgentTreeSpend {
	const { observers, rootSessionFile, rootSessionId, sessionCosts } = args;
	const rows: AgentRef[] = [];
	const observedById = new Map<string, ObservableSession>();
	// Multi-session hosts (ACP, SDK) register each root as `kind: "main"` under
	// its own id, not `MAIN_AGENT_ID`. A root and its advisors are billed apart
	// from the tree, and a root's transcript always belongs to itself. A `main`
	// session that names this tree's root (a security scan) is a member, not a root.
	const mainIds = new Set([MAIN_AGENT_ID]);
	for (const ref of args.refs) {
		if (ref.kind === "main" && (rootSessionId === undefined || ref.history?.rootSessionId !== rootSessionId)) {
			mainIds.add(ref.id);
		}
	}
	for (const ref of args.refs) {
		if (mainIds.has(ref.id)) continue;
		if (ref.kind === "advisor" && mainIds.has(ref.parentId ?? MAIN_AGENT_ID)) continue;
		const observed = observers?.getSession(ref.id);
		const refRootSessionId = ref.history?.rootSessionId;
		const inTree =
			rootSessionId !== undefined && refRootSessionId !== undefined
				? refRootSessionId === rootSessionId
				: ref.sessionFile
					? Boolean(rootSessionFile) && isSessionTreeRef(ref, rootSessionFile)
					: observed !== undefined;
		if (!inTree) continue;
		rows.push(ref);
		if (observed) observedById.set(ref.id, observed);
	}
	return aggregateCost({ rows, observedById, sessionCosts });
}

/**
 * A session's server-reported AI credits: its own recorded calls (`usage`, its usage index) plus
 * its subagent tree's (`tree`, from {@link sumSubagentTreeCost}). Undefined until a call reported
 * a charge or missed its frame.
 */
export function sessionTreeAiu(
	usage: Pick<UsageStatistics, "aiuNano" | "aiuUnknownCalls">,
	tree: AgentTreeSpend,
): AiuTotals | undefined {
	return sessionAiu({ nano: usage.aiuNano, unknownCalls: usage.aiuUnknownCalls }, tree.aiu);
}
