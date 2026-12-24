/**
 * State of the Agent Hub transcript viewer: a parked subagent's, an
 * advisor's or a collab guest's transcript (no live in-view session).
 *
 * Local transcripts tail append-only growth: an unchanged file identity and
 * matching sentinel windows mean only new JSONL is parsed and appended; a
 * rewrite, truncation or rotation reloads the whole file. Remote (collab
 * guest) transcripts read the host's byte-capped increments. The message
 * draft revives a parked agent (or steers a live one) on send; advisors are
 * read-only.
 */
import type * as fs from "node:fs";
import type { AssistantMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { getPreservedArchive } from "@oh-my-pi/snapcompact";
import type { CustomMessageContent } from "../../../session/messages";
import {
	IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
	type IdleCompactionMarkerInfo,
	isIdleCompactionMarkerInfo,
} from "../../../session/compaction/labels";
import { pairedIdleCompaction } from "../../../session/transcript/idle-compaction-marker";
import type { CompactionSummary } from "../../transcript/messages/summaries";
import { type Accessor, signal, untrack } from "@oh-my-pi/pi-tui";
import { formatDuration, inflateGzipContent, inflateGzipContentSync, logger } from "@oh-my-pi/pi-utils";
import type { TranscriptFileIdentity } from "@oh-my-pi/pi-wire";
import { legacyTextToRichText, richTextToPlainCopy } from "../../../atoms";
import type { Settings } from "../../../config/settings";
import { sanitizeDisplaySingleLine } from "../../../extensibility/inventory/display-text";
import type { AgentRecordLike, OwnedSupervisorJobs } from "../../../registry/agent-hub-types";
import type { ObservableSession } from "../../../task/session-observer-registry";
import { formatModelString } from "../../../config/model-resolver";
import type { AgentHubRemote, AgentHubRemoteTranscript } from "../../../modes/view-model/overlays/agent-hub";
import {
	type AgentDisplayState,
	type AgentRuntime,
	agentDisplayState,
	agentPresentation,
	agentRuntime,
	leadsWithId,
	progressMetrics,
} from "../../../modes/view-model/overlays/agent-hub-projection";
import type { SecretObfuscator } from "../../../secrets/obfuscator";
import type { SentPrompt } from "../../transcript/messages/user-message";
import type {
	AgentTranscriptEntry,
	AgentTranscriptSource,
} from "../../../modes/view-model/overlays/agent-transcript-viewer";
import { type TurnUsageSummary, TurnUsageTally } from "../../../modes/view-model/overlays/usage-row";
import { imageContent, textContent } from "../../../session/transcript/transcript-entry";
import { resolveEditToolMode } from "../../../utils/edit-mode";
import { fileChangeCalls } from "../../../session/transcript/file-change-calls";
import { jobFrameResult, type JobResultData, jobResultOf } from "../../../session/transcript/tool-execution";
import { fileChangeToolCall, ToolCall, type ToolCallOptions, type ToolCallResult } from "../../transcript/tool-block";
import type { LineValue } from "./common";
import { getKeybindings } from "../../../config/keybindings/keybindings";
import { sendOperatorMessage } from "../../../registry/agent-chat";

export type ViewerAgentStatus = "running" | "idle" | "parked" | "aborted";

/** An entry the viewer replays: a message, a compaction, or a backgrounded call's final job frame ({@link jobResultOf}). */
type ViewerEntry =
	| Extract<AgentTranscriptEntry, { type: "message" | "compaction" }>
	| { readonly type: "jobResult"; readonly at: number; readonly data: JobResultData };

/** The registry entry the viewer reads; the optional fields carry identity, execution and timing. */
export interface ViewerAgentRef extends Partial<
	Pick<
		AgentRecordLike,
		"id" | "displayName" | "sessionTitle" | "peer" | "execution" | "external" | "lifecycle" | "history" | "session"
	>
> {
	readonly kind: string;
	readonly status: ViewerAgentStatus;
	readonly parentId?: string;
	readonly sessionFile?: string | null;
}

/** Header identity, true state and actual run timing; the agent id stays the viewer's address. */
export interface ViewerPresentation {
	readonly primary: string;
	/** Companion of {@link primary}: the readable name beside a native id, or the id beside an external name. */
	readonly secondary?: string;
	readonly title?: string;
	readonly route?: string;
	readonly state: AgentDisplayState;
	readonly runtime?: AgentRuntime;
}

/**
 * The session's handlers of transcript controls (a prompt's copy and edit,
 * a reply's copy, a turn's hold menu). The viewer's blocks run the same ones
 * as the session's own transcript.
 */
export interface ViewerTranscriptActions {
	/** A prompt bubble's control or hold-menu entry (`copy-message`, `edit-turn`, `rewind-turn`, …). */
	prompt(act: string, prompt: SentPrompt): void;
	/** A reply's control or hold-menu entry (`copy-answer`, `retry-turn`, …). */
	reply(act: string, message: AssistantMessage, copyText?: string): void;
}

/** The progress snapshot behind the stats row. */
export interface ViewerProgress {
	readonly contextTokens?: number;
	readonly contextWindow?: number;
	readonly durationMs: number;
	readonly toolCount: number;
	readonly cost: number;
}

export interface AgentTranscriptViewerDeps {
	readonly agentId: string;
	readonly transcript: AgentTranscriptSource;
	readonly registry: { get(id: string): ViewerAgentRef | undefined };
	/** Collab guest: the host serves the transcript. */
	readonly remote?: AgentHubRemote;
	/** Progress snapshot source for the stats row. */
	readonly observers?: {
		getSession(id: string):
			| {
					/** `"active"` while the agent runs; its elapsed time then advances from {@link progressAt}. */
					readonly status?: string;
					readonly progress?: ViewerProgress;
					/** `Date.now()` when {@link progress} arrived; its `durationMs` was current then. */
					readonly progressAt?: number;
			  }
			| undefined;
	};
	/** Local Supervisor prompts require durable ownership, separately from transcript access. */
	readonly supervisorOwned?: OwnedSupervisorJobs;
	/** Revive+prompt path of messageable local agents (lazy). */
	readonly lifecycle?: () => {
		ensureLive(
			id: string,
		): Promise<{ prompt(text: string, options: { streamingBehavior: "steer" }): Promise<unknown> }>;
	};
	/** Terminal rows (the viewer fills the screen). */
	readonly terminalRows: () => number;
	/** Keys that toggle tool and thinking expansion (`ctrl+o`). */
	readonly expandKeys: readonly string[];
	/** Keys that close the whole hub. */
	readonly hubKeys: readonly string[];
	/** Close this viewer (back to the hub). */
	readonly onClose: () => void;
	/** Close the viewer and the hub. */
	readonly onHubClose: () => void;
	/** Re-read interval (ms); default 250. */
	readonly pollMs?: number;
	/** Entry to start the terminal view at (opened from an activity row). */
	readonly initialEntryId?: string;
	/** Transcript controls; blocks only show them with a handler. */
	readonly actions?: ViewerTranscriptActions;
	/** Local view secret identities, when the registry can supply them. */
	readonly obfuscator?: () => SecretObfuscator | undefined;
	/** The terminal's clock (`hour12`) prompt times follow; the locale default when undefined. */
	readonly hour12?: Accessor<boolean | undefined>;
	/** Opens the inspector of a bash card's command. */
	readonly inspectShell?: ToolCallOptions["inspectShell"];
	/**
	 * Settings the agent ran under (a subagent reads `edit.*` through to its parent's). Each
	 * reply's `edit` calls parse in the mode they select for the model that wrote it; without
	 * them a hashline, sloppy or magic call shows no target path.
	 */
	readonly settings?: Settings;
}

/** One block of the transcript. */
export type ViewerBlock =
	| (SentPrompt & {
			readonly kind: "user";
			readonly id: string;
			readonly synthetic: boolean;
			/** Host-attributed input (an agent's IRC steer or follow-up): drawn as a labelled card, raw text behind the fold. */
			readonly agentInput?: UserMessage;
			readonly liveSteered: boolean;
	  })
	| {
			readonly kind: "parentIrc";
			readonly id: string;
			readonly parentIrc: { readonly from: string; readonly body: string };
			readonly timestamp: number;
	  }
	| {
			readonly kind: "assistant";
			readonly id: string;
			readonly message: AssistantMessage;
			readonly usage: TurnUsageSummary | undefined;
	  }
	| { readonly kind: "tool"; readonly id: string; readonly call: ToolCall }
	| (CompactionSummary & { readonly kind: "compaction"; readonly id: string; readonly frameCount: number })
	| { readonly kind: "handoff"; readonly id: string; readonly content: CustomMessageContent }
	| { readonly kind: "compactionMarker"; readonly id: string; readonly info: IdleCompactionMarkerInfo }
	| { readonly kind: "branch"; readonly id: string; readonly summary: string };

/** Keep the divider metadata, not the archive frames and provider payloads of each pass. */
function compactionBlock(id: string, message: CompactionSummary, frameCount: number): ViewerBlock {
	const { summary, method, idle, tokensBefore, tokensAfter, warning } = message;
	return { kind: "compaction", id, summary, method, idle, tokensBefore, tokensAfter, warning, frameCount };
}

const POLL_MS = 250;
/** Every Nth idle poll re-reads the sentinels (rewrites that keep size and mtime). */
const SENTINEL_CHECK_EVERY = 5;
const SENTINEL_BYTES = 4096;

interface Sentinel {
	readonly offset: number;
	readonly bytes: Buffer;
}

interface LocalState {
	readonly path: string;
	readonly dev: number;
	readonly ino: number;
	readonly size: number;
	readonly mtimeMs: number;
	/** Bytes after the last complete line. */
	readonly pending: string;
	readonly sentinels: readonly Sentinel[];
}

function readRange(source: AgentTranscriptSource["fs"], file: string, offset: number, length: number): Buffer {
	const buffer = Buffer.alloc(Math.max(0, length));
	if (length <= 0) return buffer;
	const fd = source.openSync(file, "r");
	try {
		let read = 0;
		while (read < length) {
			const n = source.readSync(fd, buffer, read, length - read, offset + read);
			if (n <= 0) break;
			read += n;
		}
		return read === length ? buffer : buffer.subarray(0, read);
	} finally {
		source.closeSync(fd);
	}
}

/** The head and tail windows of the first `size` bytes. */
function sentinelWindows(size: number): number[] {
	if (size <= 0) return [];
	const tail = Math.max(0, size - SENTINEL_BYTES);
	return tail === 0 ? [0] : [0, tail];
}

function sentinelsOf(data: Buffer): Sentinel[] {
	return sentinelWindows(data.byteLength).map(offset => ({
		offset,
		bytes: Buffer.from(data.subarray(offset, Math.min(data.byteLength, offset + SENTINEL_BYTES))),
	}));
}

/** Complete JSONL lines of `text` and the partial line after them. */
function splitComplete(text: string): { complete: string; pending: string } {
	const at = text.lastIndexOf("\n");
	return at < 0 ? { complete: "", pending: text } : { complete: text.slice(0, at + 1), pending: text.slice(at + 1) };
}

export class AgentTranscriptViewerModel {
	/** Bumped on every change either face shows. */
	readonly rev = signal(0);
	readonly blocks = signal<readonly ViewerBlock[]>([]);
	/** Tools and thinking expanded (Ctrl+O). */
	readonly expanded = signal(false);
	/** Model of the transcript (first assistant reply, else the last model change). */
	model: string | undefined;
	/** Send failure shown above the draft. */
	notice: string | undefined;
	/** The last owned Supervisor prompt was accepted; shown in place of a notice. */
	delivered = false;
	draft: LineValue = { text: "", cursor: 0 };
	/** Terminal body scroll (logical rows) and whether it sticks to the end. */
	scroll = 0;
	followTail = true;
	/** Entry the next terminal paint scrolls to, once. */
	revealEntry: string | undefined;
	/** Body geometry of the last terminal paint. */
	bodyRows = 0;
	bodyHeight = 1;

	remoteError = "";
	remoteUnavailable = false;
	hasRemoteData = false;
	#remoteBytes = 0;
	#remoteInFlight = false;
	#remoteToken = 0;
	/** The host file of the last remote read, sent back with the next one. */
	#remoteFile: TranscriptFileIdentity | undefined;

	#local: LocalState | undefined;
	#localUnavailable = "";
	#loading = false;
	#idlePolls = 0;
	#tools = new Map<string, ToolCall>();
	#tally = new TurnUsageTally();
	#poll: NodeJS.Timeout | undefined;
	#disposed = false;
	/** The registry entry and progress last shown. */
	#meta: string;

	constructor(readonly deps: AgentTranscriptViewerDeps) {
		this.revealEntry = deps.initialEntryId;
		this.#meta = this.#metaSignature();
		this.#refresh(false);
		this.#poll = setInterval(() => this.poll(), deps.pollMs ?? POLL_MS);
		this.#poll.unref?.();
	}

	/** Re-read the transcript, and show registry or progress changes. */
	poll(): void {
		this.#refresh(true);
		const meta = this.#metaSignature();
		if (meta === this.#meta) return;
		this.#meta = meta;
		this.touch();
	}

	#metaSignature(): string {
		const ref = this.ref();
		const view = this.presentation();
		// A live runtime is clocked from its start; only a settled span changes the signature.
		const runtime = view?.runtime
			? view.runtime.live
				? ["live", Math.round((Date.now() - view.runtime.ms) / 1000)]
				: ["ran", view.runtime.ms]
			: undefined;
		const progress = this.progress();
		// A running agent's time advances every poll: compare it as the stats row shows it, so the row redraws only when that text changes.
		const shown = progress && { ...progress, durationMs: formatDuration(progress.durationMs) };
		return JSON.stringify([
			ref?.status,
			ref?.kind,
			ref?.parentId,
			ref?.sessionFile,
			view?.primary,
			view?.secondary,
			view?.title,
			view?.route,
			view?.state.label,
			runtime,
			this.sendable,
			shown,
		]);
	}

	touch(): void {
		this.rev.set(untrack(this.rev) + 1);
	}

	ref(): ViewerAgentRef | undefined {
		return this.deps.registry.get(this.deps.agentId);
	}

	/**
	 * Advisors are read-only; native agents revive on send. A local external execution
	 * takes prompts only through its durable owner's steer capability; a collab guest
	 * may prompt a connected running job through the host.
	 */
	get sendable(): boolean {
		const ref = this.ref();
		if (!ref || ref.kind === "advisor") return false;
		if (ref.kind === "external") {
			return this.deps.remote
				? ref.status === "running" && ref.execution?.connection !== "disconnected"
				: this.deps.supervisorOwned?.capabilities(this.deps.agentId).steer.available === true;
		}
		return Boolean(this.deps.remote || this.deps.lifecycle);
	}

	/** Revoking send permission must not hide or strand an existing draft. */
	get editable(): boolean {
		return this.sendable || this.draft.text.length > 0;
	}

	/** Whether the agent runs outside this process (a Supervisor job or another peer). */
	get external(): boolean {
		return this.ref()?.kind === "external";
	}

	/** Identity, true state and actual run timing for the header. */
	presentation(): ViewerPresentation | undefined {
		const ref = this.ref();
		if (!ref) return undefined;
		const record = { ...ref, id: this.deps.agentId, displayName: ref.displayName ?? "" } as AgentRecordLike;
		const observed = this.deps.observers?.getSession(this.deps.agentId) as ObservableSession | undefined;
		const identity = agentPresentation(record);
		const id = sanitizeDisplaySingleLine(this.deps.agentId);
		const name = identity.name;
		const native = leadsWithId(record);
		return {
			primary: name && !native ? name : id,
			secondary: name ? (native ? ` · ${name}` : ` ${id}`) : undefined,
			title: identity.title,
			route: identity.route,
			state: agentDisplayState(record),
			runtime: agentRuntime(record, observed, progressMetrics(observed) ?? ref.history?.metrics),
		};
	}

	/** The latest progress; a running agent's elapsed time advances from the snapshot's arrival, as snapshots that would only advance the clock are not sent. */
	progress(): ViewerProgress | undefined {
		const session = this.deps.observers?.getSession(this.deps.agentId);
		const progress = session?.progress;
		if (!progress || session.status !== "active" || session.progressAt === undefined) return progress;
		return { ...progress, durationMs: progress.durationMs + Math.max(0, Date.now() - session.progressAt) };
	}

	/** What the body says while there are no messages. */
	placeholder(): string {
		if (this.deps.remote || this.external) {
			if (this.remoteError) return this.remoteError;
			if (this.remoteUnavailable) return "Transcript lives on the host — not available.";
			return this.hasRemoteData ? "No messages yet." : "Loading transcript from host…";
		}
		return this.ref()?.sessionFile ? "No messages yet." : "No session file available yet.";
	}

	/** The error shown above the draft: a send failure, else a remote read error under shown messages. */
	/** Success line in place of a notice: an owned Supervisor prompt was accepted. */
	deliveredNotice(): string | undefined {
		return this.delivered && !this.shownNotice() ? "Prompt delivered to Supervisor." : undefined;
	}

	shownNotice(): string | undefined {
		return this.notice ?? (this.remoteError && untrack(this.blocks).length > 0 ? this.remoteError : undefined);
	}

	dispose(): void {
		this.#disposed = true;
		this.#stopPolling();
		this.#remoteToken++;
		this.#retireCalls();
	}

	/** Unlist the shown rows, then dispose their calls: they own what their presenters built, and nothing else retires them. */
	#retireCalls(): void {
		const calls = [...this.#tools.values()];
		this.#tools.clear();
		this.blocks.set([]);
		for (const call of calls) call.dispose();
	}

	#stopPolling(): void {
		clearInterval(this.#poll);
		this.#poll = undefined;
	}

	// ─── Loading ──────────────────────────────────────────────────────────

	#refresh(allowAsync: boolean): void {
		if (this.#disposed) return;
		if (this.deps.remote || this.external) {
			this.#fetchRemote();
			return;
		}
		if (this.#loading) return;
		const file = this.ref()?.sessionFile;
		if (!file) {
			this.#clearLocal("none");
			return;
		}
		let stat: fs.Stats;
		try {
			stat = this.deps.transcript.fs.statSync(file);
		} catch {
			this.#clearLocal("missing");
			return;
		}
		const state = this.#local;
		if (state && state.path === file && state.dev === stat.dev && state.ino === stat.ino) {
			if (stat.size === state.size && stat.mtimeMs === state.mtimeMs) {
				if (++this.#idlePolls < SENTINEL_CHECK_EVERY) return;
				this.#idlePolls = 0;
				if (!this.#sentinelsHold(file, state)) this.#loadFull(file, stat, allowAsync);
				return;
			}
			if (stat.size > state.size && this.#sentinelsHold(file, state)) {
				this.#appendLocal(file, stat, state, allowAsync);
				return;
			}
		}
		this.#loadFull(file, stat, allowAsync);
	}

	#clearLocal(reason: string): void {
		if (!this.#local && this.#localUnavailable === reason) return;
		this.#local = undefined;
		this.#localUnavailable = reason;
		this.model = undefined;
		this.#rebuild([]);
	}

	#sentinelsHold(file: string, state: LocalState): boolean {
		try {
			return state.sentinels.every(sentinel =>
				readRange(this.deps.transcript.fs, file, sentinel.offset, sentinel.bytes.byteLength).equals(sentinel.bytes),
			);
		} catch {
			return false;
		}
	}

	#loadFull(file: string, stat: fs.Stats, allowAsync: boolean): void {
		const promises = allowAsync ? this.deps.transcript.fs.promises : undefined;
		if (promises) {
			this.#loading = true;
			promises
				.readFile(file)
				.then(async data => {
					const content = await inflateGzipContent(data);
					this.#loading = false;
					if (!this.#disposed) this.#applyFull(file, stat, data, content);
				})
				.catch((error: unknown) => {
					// The state stays: the next poll retries.
					this.#loading = false;
					logger.debug("transcript viewer: read failed", { error: String(error) });
				});
			return;
		}
		try {
			const data = this.deps.transcript.fs.readFileSync(file);
			this.#applyFull(file, stat, data, inflateGzipContentSync(data));
		} catch (error) {
			logger.debug("transcript viewer: read failed", { error: String(error) });
		}
	}

	/**
	 * `data` is the file's bytes, `content` their inflation when gc compressed the
	 * file. Size and sentinels track the on-disk bytes: nothing appends to a
	 * gzip-content file (a writer inflates it first, under a new inode), so an
	 * idle poll stays idle and a rewrite still reloads.
	 */
	#applyFull(file: string, stat: fs.Stats, data: Buffer, content: Uint8Array): void {
		// Identity and mtime after the read: the file may have grown since the stat.
		let after = stat;
		try {
			after = this.deps.transcript.fs.statSync(file);
		} catch {}
		const text = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString("utf-8");
		const { complete, pending } = splitComplete(text);
		this.#localUnavailable = "";
		this.#local = {
			path: file,
			dev: after.dev,
			ino: after.ino,
			size: data.byteLength,
			mtimeMs: after.mtimeMs,
			pending,
			sentinels: sentinelsOf(data),
		};
		this.model = undefined;
		this.#rebuild(this.#messages(this.deps.transcript.parseEntries(complete)));
	}

	#appendLocal(file: string, stat: fs.Stats, state: LocalState, allowAsync: boolean): void {
		let chunk: string;
		let sentinels: Sentinel[];
		try {
			chunk = readRange(this.deps.transcript.fs, file, state.size, stat.size - state.size).toString("utf-8");
			sentinels = sentinelWindows(stat.size).map(offset => ({
				offset,
				bytes: readRange(this.deps.transcript.fs, file, offset, Math.min(SENTINEL_BYTES, stat.size - offset)),
			}));
		} catch (error) {
			logger.debug("transcript viewer: tail read failed", { error: String(error) });
			this.#loadFull(file, stat, allowAsync);
			return;
		}
		const { complete, pending } = splitComplete(state.pending + chunk);
		this.#local = { ...state, size: stat.size, mtimeMs: stat.mtimeMs, pending, sentinels };
		const previousModel = this.model;
		const parsed = complete ? this.#messages(this.deps.transcript.parseEntries(complete)) : [];
		if (parsed.length > 0) this.#append(parsed);
		else if (this.model !== previousModel) this.touch();
	}

	#fetchRemote(): void {
		const remote = this.deps.remote;
		// A local external execution reads through its owner's controls; a guest through the host.
		const external = remote ? undefined : this.ref()?.external;
		if (this.#remoteInFlight) return;
		if (!external && !remote) {
			if (!this.remoteUnavailable) {
				this.remoteUnavailable = true;
				this.touch();
			}
			return;
		}
		const from = this.#remoteBytes;
		const token = ++this.#remoteToken;
		this.#remoteInFlight = true;
		// `from` is 0 or the end of a whole record parsed: the host starts the viewer over when a rewrite moved it,
		// or replaced the file `#remoteFile` names.
		(external
			? external.readTranscript(from)
			: remote!.readTranscript(this.deps.agentId, from, { atRecordStart: true, file: this.#remoteFile })
		)
			// An external backend's page names no file: it starts over through `reset` instead.
			.then((result: AgentHubRemoteTranscript | null) => {
				if (token !== this.#remoteToken || this.#disposed) return;
				this.#remoteInFlight = false;
				if (!result) {
					if (!this.hasRemoteData && !this.remoteUnavailable) {
						this.remoteUnavailable = true;
						this.touch();
					}
					return;
				}
				if (result.error) {
					this.remoteError = result.error;
					this.hasRemoteData = true;
					this.remoteUnavailable = false;
					this.#stopPolling();
					this.touch();
					return;
				}
				if (result.reset || result.newSize < from) {
					// A new generation, or a host transcript that rotated or was rewritten: drop the stale rows.
					this.#remoteBytes = 0;
					this.#remoteFile = undefined;
					this.remoteError = "";
					this.hasRemoteData = false;
					this.model = undefined;
					this.#rebuild([]);
					// An explicit reset carries the replacement in this page; a legacy shrink
					// notification requires another read from zero.
					if (!result.reset) {
						this.#fetchRemote();
						return;
					}
				}
				this.remoteUnavailable = false;
				this.remoteError = "";
				this.hasRemoteData = true;
				const { complete, pending } = splitComplete(result.text);
				// newSize includes the backend's generation base; the incomplete trailing line stays unread.
				this.#remoteBytes = result.newSize - Buffer.byteLength(pending, "utf-8");
				this.#remoteFile = result.file;
				const parsed = complete ? this.#messages(this.deps.transcript.parseEntries(complete)) : [];
				if (parsed.length > 0) this.#append(parsed);
				else this.touch();
			})
			.catch((error: unknown) => {
				if (token !== this.#remoteToken || this.#disposed) return;
				this.#remoteInFlight = false;
				this.remoteError = error instanceof Error ? error.message : String(error);
				this.touch();
				logger.warn("transcript viewer: remote fetch failed", { id: this.deps.agentId, error: String(error) });
			});
	}

	/** Messages, compactions and recorded job frames, noting the model (the first reply's, a model change's). */
	#messages(entries: readonly AgentTranscriptEntry[]): ViewerEntry[] {
		const messages: ViewerEntry[] = [];
		for (const entry of entries) {
			if (entry.type === "message") {
				messages.push(entry);
				if (!this.model && entry.message.role === "assistant") this.model = entry.message.model;
			} else if (entry.type === "compaction") messages.push(entry);
			else if (entry.type === "model_change") this.model = entry.model;
			else {
				const data = jobResultOf(entry);
				if (data) messages.push({ type: "jobResult", at: Date.parse(entry.timestamp), data });
			}
		}
		return messages;
	}

	/** The cards of the files call `toolCallId` changed, listed in `details.changes`, onto `added`. */
	#addFileChanges(added: ViewerBlock[], toolCallId: string, toolName: string, details: unknown, at: number): void {
		for (const change of fileChangeCalls(toolCallId, toolName, details)) {
			const card = fileChangeToolCall(change, at, this.deps.obfuscator);
			card.setExpanded(untrack(this.expanded));
			this.#tools.set(change.id, card);
			added.push({ kind: "tool", id: change.id, call: card });
		}
	}

	#rebuild(entries: readonly ViewerEntry[]): void {
		this.#retireCalls();
		this.#tally.reset();
		this.#append(entries);
	}

	#append(entries: readonly ViewerEntry[]): void {
		const added: ViewerBlock[] = [];
		for (const entry of entries) {
			if (entry.type === "jobResult") {
				// The job's last frame supersedes the call's "running" result; its files follow from when it settled.
				const { toolCallId, toolName, result: frame } = entry.data;
				const call = this.#tools.get(toolCallId);
				if (!call) continue;
				const { result, partial } = jobFrameResult(frame);
				call.updateResult(result, partial, entry.at);
				this.#addFileChanges(added, toolCallId, toolName, frame.details, entry.at);
				continue;
			}
			if (entry.type === "compaction") {
				added.push(compactionBlock(entry.id, entry, getPreservedArchive(entry.preserveData)?.frames.length ?? 0));
				continue;
			}
			const message = entry.message;
			// A turn's prompt starts its clock, as in the main transcript (`/skill:` and collab prompts included).
			this.#tally.observe(message);
			switch (message.role) {
				case "user":
				case "developer": {
					if (message.role !== "user") break;
					if (message.parentIrc) {
						added.push({
							kind: "parentIrc",
							id: entry.id,
							parentIrc: message.parentIrc,
							timestamp: message.timestamp,
						});
						break;
					}
					const richText =
						message.richText ??
						legacyTextToRichText(textContent(message.content), {
							keepMath: true,
							obfuscator: this.deps.obfuscator?.(),
						});
					const images = imageContent(message.content);
					if (richText.length === 0 && images.length === 0) break;
					added.push({
						kind: "user",
						id: entry.id,
						text: richTextToPlainCopy(richText),
						richText,
						synthetic: message.synthetic ?? false,
						...(message.attribution === "agent" ? { agentInput: message } : {}),
						timestamp: message.timestamp,
						liveSteered: message.liveSteered === true,
						images,
					});
					break;
				}
				case "assistant": {
					const usage = this.#tally.add(message);
					added.push({ kind: "assistant", id: entry.id, message, usage });
					for (const part of message.content) {
						if (part.type !== "toolCall") continue;
						const call = new ToolCall({
							obfuscator: this.deps.obfuscator,
							id: part.id,
							name: part.name,
							args: part.arguments,
							...(this.deps.inspectShell ? { inspectShell: this.deps.inspectShell } : {}),
						});
						const settings = this.deps.settings;
						if (settings && part.name === "edit") {
							const model = formatModelString({ provider: message.provider, id: message.model });
							call.setRenderContext({
								editMode: resolveEditToolMode({ settings, getActiveModelString: () => model }),
							});
						}
						call.setArgsComplete();
						call.setExpanded(untrack(this.expanded));
						this.#tools.set(part.id, call);
						added.push({ kind: "tool", id: part.id, call });
					}
					break;
				}
				case "toolResult": {
					const call = this.#tools.get(message.toolCallId);
					if (!call) break;
					call.updateResult(
						{ content: message.content, details: message.details, isError: message.isError } as ToolCallResult,
						false,
					);
					call.seal();
					this.#addFileChanges(added, message.toolCallId, message.toolName, message.details, message.timestamp);
					break;
				}
				case "compactionSummary":
					added.push(compactionBlock(entry.id, message, message.images?.length ?? 0));
					break;
				case "custom":
					if (message.display === false) break;
					if (message.customType === "handoff") {
						added.push({ kind: "handoff", id: entry.id, content: message.content });
					} else if (
						message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE &&
						isIdleCompactionMarkerInfo(message.details)
					) {
						const previous = added.at(-1) ?? untrack(this.blocks).at(-1);
						const idle = previous?.kind === "compaction" && pairedIdleCompaction(previous, message.details);
						if (idle) {
							const merged = { ...previous, idle };
							if (added.length) added[added.length - 1] = merged;
							else this.blocks.set(untrack(this.blocks).with(-1, merged));
						} else {
							added.push({ kind: "compactionMarker", id: entry.id, info: message.details });
						}
					}
					break;
				case "branchSummary":
					added.push({ kind: "branch", id: entry.id, summary: message.summary });
					break;
			}
		}
		if (added.length > 0) this.blocks.set([...untrack(this.blocks), ...added]);
		this.touch();
	}

	// ─── Input ────────────────────────────────────────────────────────────

	toggleExpanded(): void {
		const expanded = !untrack(this.expanded);
		this.expanded.set(expanded);
		for (const call of this.#tools.values()) call.setExpanded(expanded);
		this.touch();
	}

	/** Esc: clear a non-empty draft, else close. */
	escape(): void {
		if (this.draft.text.length > 0) {
			this.draft = { text: "", cursor: 0 };
			this.touch();
			return;
		}
		this.deps.onClose();
	}

	submit(): void {
		if (!this.sendable) {
			// The draft outlives the permission it was written under: keep it editable, send nothing.
			this.notice = "Prompt is no longer available for this agent.";
			this.delivered = false;
			this.touch();
			return;
		}
		const draft = this.draft.text;
		const text = draft.trim();
		this.draft = { text: "", cursor: 0 };
		this.touch();
		if (!text) return;
		this.notice = undefined;
		this.delivered = false;
		const id = this.deps.agentId;
		const owned = this.deps.supervisorOwned;
		if (this.external && !this.deps.remote && owned) {
			void owned
				.prompt(id, text)
				.then(() => {
					if (!this.#disposed) this.delivered = true;
				})
				.catch((error: unknown) => {
					if (this.#disposed) return;
					this.notice = error instanceof Error ? error.message : String(error);
					// A rejected prompt returns to the draft unless a new one was started.
					if (this.draft.text.length === 0) this.draft = { text: draft, cursor: draft.length };
				})
				.finally(() => {
					if (!this.#disposed) this.touch();
				});
			return;
		}
		if (this.deps.remote) {
			this.deps.remote.chat(id, text);
			return;
		}
		if (this.external) return;
		const lifecycle = this.deps.lifecycle;
		if (!lifecycle) return;
		void (async () => {
			try {
				// Revives a parked agent; steers a live one mid-turn; an extension's agent gets it through its receiver.
				await sendOperatorMessage(id, text, { lifecycle: lifecycle() });
			} catch (error) {
				this.notice = error instanceof Error ? error.message : String(error);
			}
			this.touch();
		})();
	}

	/** Scroll the terminal body by `delta` rows (against the last paint's geometry). */
	scrollBy(delta: number): void {
		const max = Math.max(0, this.bodyRows - this.bodyHeight);
		this.scroll = Math.max(0, Math.min(max, this.scroll + delta));
		this.followTail = this.scroll >= max;
		this.touch();
	}

	scrollToTop(): void {
		this.scrollBy(Number.NEGATIVE_INFINITY);
	}

	scrollToBottom(): void {
		this.scrollBy(Number.POSITIVE_INFINITY);
	}

	/** Terminal keys before the draft gets them; true when handled. */
	key(id: string, text: string | undefined): boolean {
		if (this.deps.hubKeys.includes(id)) {
			this.deps.onHubClose();
			return true;
		}
		if (id === "escape") {
			this.escape();
			return true;
		}
		if (this.deps.expandKeys.includes(id)) {
			this.toggleExpanded();
			return true;
		}
		// Typing a message takes every key; an empty draft leaves them to scrolling.
		if (!this.editable || this.draft.text.trim() === "") {
			const page = Math.max(1, this.bodyHeight);
			const delta: Record<string, number> = {
				up: -1,
				down: 1,
				k: -1,
				j: 1,
				"shift+up": -5,
				"shift+down": 5,
				pageUp: -page,
				pageDown: page,
			};
			if (delta[id] !== undefined) {
				this.scrollBy(delta[id]);
				return true;
			}
			if (id === "home" || text === "g") {
				this.scrollToTop();
				return true;
			}
			if (id === "end" || text === "G") {
				this.scrollToBottom();
				return true;
			}
		}
		if (this.editable && getKeybindings().matchesId(id, "tui.input.submit")) {
			this.submit();
			return true;
		}
		return false;
	}
}
