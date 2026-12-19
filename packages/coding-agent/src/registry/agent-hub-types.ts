import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { AgentEvent, AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { AgentPeerMetadata, ImageContent, Model } from "@oh-my-pi/pi-ai";
import type { AiuTotals } from "../session/aiu-billing";

/** Identity of the ambient main session in the agent roster. */
export const MAIN_AGENT_ID = "Main";

/** Lifecycle state shown in the roster. */
export type AgentStatus = "running" | "idle" | "parked" | "aborted";

/** Usage summary consumed by the roster and inspector. */
export interface AgentMetricsSummary {
	tokens: number;
	requests: number;
	tools: number;
	cost: number;
	durationMs: number;
	durationKind?: "active" | "span" | "unknown";
	contextTokens?: number;
	contextWindow?: number;
}

/**
 * Where an agent runs when not in this process, as the extension that runs it reports it (`ctx.startAgent`).
 * A display-only report on an agent this session owns and records; an {@link ExternalAgentExecution} is the confirmed
 * state of a child another backend owns.
 */
export interface AgentExecution {
	/** Machine or host label. */
	host?: string;
	/** Its job id on that host. */
	jobId?: string;
	/** Its session id on that host. */
	sessionId?: string;
	/** When it started there, as epoch milliseconds. */
	startedAt?: number;
	/** When it finished there, as epoch milliseconds. */
	finishedAt?: number;
}

/** Confirmed execution metadata for an externally owned child. */
export interface ExternalAgentExecution {
	/** `supervisor` for a Supervisor job; an extension's external agent names its own backend. */
	backend: string;
	jobId: string;
	machine?: string;
	sessionId?: string;
	/** Observed worker session title, distinct from the launch name. */
	sessionTitle?: string;
	/** Authoritative backend execution boundaries, as epoch milliseconds. */
	startedAt?: number;
	endedAt?: number;
	model?: string;
	thinking?: string;
	/** The vendor agent backend running a Supervisor job (e.g. `claude-code`); absent on an omp host. */
	agentBackend?: string;
	/** Some turn ran on a model other than the one requested (a retry fallback or a different resolution). */
	fallback?: boolean;
	/** Selector, with its effort, that a retry fallback replaced. */
	fallbackFrom?: string;
	connection?: "connected" | "disconnected";
	status?: "running" | "done" | "error" | "canceled" | "timed_out";
	/**
	 * Execution time. While the job is running this may be live active time
	 * (backend elapsed, or time since start when elapsed is not reported).
	 * A finished job keeps only a confirmed elapsed span.
	 */
	durationMs?: number;
	/** Readable agent name. The `jobId` remains the address. */
	name?: string;
}

export type WorkerCapability = { available: true } | { available: false; reason: string };

/** Actions supported by the selected execution, not by its presentation. */
export interface WorkerViewCapabilities {
	steer: WorkerCapability;
	followUp: WorkerCapability;
	/** Stop the current turn without terminating the worker. */
	interrupt: WorkerCapability;
	/** Terminate/release the worker execution. */
	cancel: WorkerCapability;
	resume: WorkerCapability;
	images: WorkerCapability;
}

/** One composer/navigation target, backed by a real native or Supervisor execution. */
export interface WorkerView {
	readonly id: string;
	readonly backend: "native" | "supervisor";
	readonly capabilities: WorkerViewCapabilities;
	readonly isStreaming: boolean;
	readonly messages: readonly AgentMessage[];
	prompt(
		text: string,
		options: {
			streamingBehavior: "steer" | "followUp";
			images?: ImageContent[];
			richText?: readonly RichTextPart[];
			/** The text is a configured continue shortcut: a native worker resumes its unanswered turn instead. */
			continueTurn?: boolean;
		},
	): Promise<void>;
	interrupt(): Promise<void>;
	cancel(): Promise<void>;
	resume(text?: string): Promise<string>;
}

/** A stopped model loop whose run goes on, as a session reports it (`agent_pause`). */
export interface ExternalAgentPauseEvent {
	type: "agent_pause";
	messages: AgentMessage[];
	yielded: boolean;
	awaiting: boolean;
}

export type ExternalAgentViewEvent =
	| { type: "reset"; messages: readonly AgentMessage[]; events: readonly AgentEvent[] }
	| { type: "event"; event: AgentEvent | ExternalAgentPauseEvent };

/** One page of an external agent's transcript, read from a byte cursor. */
export interface ExternalTranscriptPage {
	/** Session JSONL entries from the requested byte, or from byte 0 when {@link reset} is set. */
	text: string;
	/** Cursor for the next read. */
	newSize: number;
	/** The transcript was rebuilt: `text` replaces everything read before. */
	reset?: boolean;
	/** Permanent read failure; readers show it and stop polling. */
	error?: string;
}

/** Parent-scoped backend capabilities; never serialized or replaced with a local session. */
export interface ExternalAgentControls {
	readonly capabilities: WorkerViewCapabilities;
	readonly messages: readonly AgentMessage[];
	/** Synchronously emits the current reset snapshot before delivering live updates. */
	subscribe(listener: (update: ExternalAgentViewEvent) => void): () => void;
	/** `signal` aborts a pending read (a reader that gave up). */
	readTranscript(fromByte: number, signal?: AbortSignal): Promise<ExternalTranscriptPage | null>;
	steer(text: string): Promise<void>;
	followUp(text: string): Promise<void>;
	/** Explicit continuation; returns the owned execution id to focus. */
	resume(text?: string): Promise<string>;
	cancel(): Promise<void>;
}

/** Durable session-owned external controls: Supervisor jobs. */
export interface OwnedSupervisorJobs {
	capabilities(id: string): WorkerViewCapabilities;
	prompt(id: string, text: string, mode?: "steer" | "followUp"): Promise<void>;
	cancel(id: string): Promise<void>;
	resume(id: string, text?: string): Promise<string>;
}

/** Live session data and actions used by the agent hub. */
export interface AgentHubSession {
	readonly thinkingLevel: ThinkingLevel | undefined;
	readonly model: Model | undefined;
	readonly servingModel?: { selector: string; isFallback: boolean; picked?: { selector: string } };
	/** A turn is in flight; corroborates a native `running` status. */
	readonly isStreaming?: boolean;
	readonly agent?: { state: { messages: AgentMessage[] } };
	/** Existing session ledger includes off-transcript model usage and nested-task attribution. */
	readonly sessionManager?: {
		getUsageStatistics(): { cost: number; subagentCost: number; aiuNano?: number; aiuUnknownCalls?: number };
	};
	getSessionStats(): {
		tokens: { input: number; output: number; cacheWrite: number };
		assistantMessages: number;
		toolCalls: number;
		cost: number;
		contextUsage?: { tokens: number; contextWindow: number } | null;
	};
	abort(options?: { reason?: string }): Promise<void>;
}

/** Structural view of an agent-registry record. */
export interface AgentRecordLike {
	id: string;
	displayName: string;
	sessionTitle?: string;
	/** Presentation snapshot only; never an address or routing selector. */
	peer?: AgentPeerMetadata;
	kind: "main" | "sub" | "advisor" | "external";
	parentId?: string;
	status: AgentStatus;
	session: AgentHubSession | null;
	sessionFile: string | null;
	/** Driven by an extension that runs it elsewhere: no local session to focus or revive. */
	runsElsewhere?: true;
	createdAt: number;
	lastActivity: number;
	activity?: string;
	execution?: ExternalAgentExecution;
	external?: ExternalAgentControls;
	history?: {
		agent?: string;
		modelRole?: string;
		resolvedModel?: string;
		resolvedModelIsFallback?: boolean;
		metrics?: AgentMetricsSummary;
		/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
		directCost?: number;
		/** Cumulative own-session AI credits, counted where calls are recorded (assistant messages, model_usage). */
		directAiu?: AiuTotals;
		readOnly?: boolean;
		/** Id of the main session whose subagent tree this agent belongs to; scopes the roster to that session. */
		rootSessionId?: string;
		outputPath?: string;
		patchPath?: string;
		branchName?: string;
		nestedPatchPaths?: string[];
		/** Where it ran, when an extension runs it elsewhere. */
		execution?: AgentExecution;
	};
	lifecycle?: { startedAt?: number; responseAt?: number; acceptedAt?: number; terminalAt?: number };
}

/** Registry operations needed to display a live roster. */
export interface AgentHubRegistry<TRecord extends AgentRecordLike = AgentRecordLike> {
	list(): readonly TRecord[];
	get(id: string): TRecord | undefined;
	onChange(listener: () => void): () => void;
}
