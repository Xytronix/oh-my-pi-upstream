import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	joinAdditionalContext,
	resolveToolEffect,
	TOOL_INTERRUPT_ABORT_REASON,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import type {
	CursorAgentStoreConflictEvent,
	CursorAgentStoreConflictRequest,
	CursorAgentStoreConflictResponse,
	CursorAgentStoreCursor,
	CursorBackgroundedShell,
	CursorBackgroundShellSpawnRequest,
	CursorBackgroundShellSpawnResponse,
	CursorCanvasDiagnosticsRequest,
	CursorCanvasDiagnosticsResponse,
	CursorConversationSearchHit,
	CursorConversationSearchRequest,
	CursorConversationSearchResponse,
	CursorFetchRequest,
	CursorFetchResponse,
	CursorExecFrameContext,
	CursorMcpCall,
	CursorMcpResource,
	CursorMcpResourceContent,
	Judge,
	CursorShellStreamCallbacks,
	CursorSmartModeClassifyRequest,
	CursorSmartModeClassifyResponse,
	CursorSubagentAwaitResponse,
	CursorSubagentRequest,
	CursorSubagentResponse,
	CursorTodoSnapshot,
	CursorWriteShellStdinResponse,
	CursorExecHandlers as ICursorExecHandlers,
	ToolEffect,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import type { AskToolDetails } from "./tools/details/ask";
import type { ReadUrlToolDetails } from "./tools/details/fetch";
import type { LspToolDetails } from "./tools/details/lsp";
import { SessionSearch } from "./modes/view-model/overlays/session-selector";
import {
	cursorFetchReadPath,
	cursorRawReadPath,
	omitUndefinedArgs,
	piEscapeRegexLiteral,
	piGrepSkip,
	piJoinPath,
	piLimit,
	piLsPath,
	piReadPath,
	piTimeout,
	shellDeadlineSeconds,
} from "@oh-my-pi/pi-ai/providers/cursor-pi-args";
import { editDiffString } from "@oh-my-pi/pi-natives";
import {
	escapeXmlAttribute,
	escapeXmlText,
	isEnoent,
	isRecord,
	logger,
	sanitizeText,
	untilAborted,
} from "@oh-my-pi/pi-utils";
import type { AsyncJobDetails } from "./async";
import type { Settings } from "./config/settings";
import type { CursorInteractiveHost, CursorInteractivePlan } from "./cursor-interactive";
import { cursorMcpPrefersReplaceEdit, normalizeCursorReplaceArgs } from "./cursor-replace-args";
import { createCheckoutNotice } from "./edit/checkout-notice";
import { normalizeToLF, stripBom } from "./edit/normalize";
import { cfgJudgmentAttemptTimeoutMs } from "./judgment/settings";
import { discoverAgents } from "./task/discovery";
import { isReadOnlyAgent } from "./task/read-only-policy";
import type { MCPResourceReadResult } from "./mcp/types";
import { serviceLogPath, stopService } from "./launch/services";
import type { ToolSession } from "./tools";
import type { SessionInfo } from "./session/session-listing";
import { replaceFileAtomically } from "./utils/atomic-file";
import {
	approvalRestrictions,
	denyError,
	type ResolvedApproval,
	resolveApproval,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "./tools/approval";
import { approvalTargetKey } from "./tools/approval-targets";
import { isFailedReadUrlMethod, URL_READ_BODY_SEPARATOR } from "./tools/fetch";
import { getApprovalGrants } from "./tools/approval-cache";
import {
	confineToWorkspace,
	isInternalUrlPath,
	resolveReadPath,
	resolveToCwd,
	splitPathAndSelPreferringLiteral,
} from "./tools/path-utils";
import { foregroundTaskContext } from "./task/foreground";
import { cfgToolInterceptorEnabled, cfgToolInterceptorRules } from "./tools/settings";
import { checkToolInterception, formatInterceptionDenyReason } from "./tools/tool-interceptor";
import type { EditToolDetails } from "./tools/details/edit";
import type { TodoPhase, TodoStatus } from "./tools/details/todo";

/** Phase used for Cursor-owned tasks with no local phase grouping. */
const CURSOR_TODO_PHASE = "Tasks";

/**
 * A tool instance the bridge can run, matching the erased shape the session's
 * tool registry stores. The concrete tools have narrower `execute` parameter
 * types than the default `AgentTool`, which only unify through this alias.
 */
type CursorBridgeTool = AgentTool<any, any, any>;

type CursorMcpExecution = {
	signal?: AbortSignal;
	steeringSignal?: AbortSignal;
	forceForeground?: boolean;
	/** Receives the tool's raw progress updates, alongside the emitted events. */
	onUpdate?: AgentToolUpdateCallback<unknown>;
};

/**
 * A shell Cursor addresses by numeric id: a supervised service this session
 * spawned, or a foreground bash call that bash moved into a background job.
 */
type CursorShellEntry =
	| { kind: "service"; name: string }
	| { kind: "job"; toolCallId: string; shell: CursorBackgroundedShell };

/**
 * How long a forced foreground shell may take to come back as a background
 * job. Bash answers its steering signal within a tick; a call still running
 * after this ran on a path with no job to move (cap reached at its start,
 * client terminal, still awaiting approval), so the force is refused.
 */
const FORCE_BACKGROUND_SHELL_GRACE_MS = 1_000;

/** How often a backgrounded bash job's terminal file is refreshed from its live output. */
const JOB_TERMINAL_REFRESH_MS = 1_000;

/** A subagent run that settled: what a foreground call or an await reports. */
type CursorSubagentFinal = Exclude<CursorSubagentResponse, { backgrounded: true }>;

/**
 * The live MCP connections Cursor's resource frames are answered from.
 *
 * Named so every construction site can hand over the same adapter; a session
 * and its advisors share one set of connections.
 */
export interface CursorMcpResourceAdapter {
	serverNames(): string[];
	getServerResources(
		name: string,
	): Promise<{ resources: { uri: string; name?: string; description?: string; mimeType?: string }[] } | undefined>;
	readServerResource(name: string, uri: string): Promise<MCPResourceReadResult | undefined>;
}

interface CursorExecBridgeOptions {
	cwd: string;
	getCwd?: () => string;
	tools: Map<string, AgentTool>;
	/** Resolves execution overrides (mounted tool-command permission wrappers) before the canonical map. */
	getExecutableTool?: (name: string) => AgentTool | undefined;
	/**
	 * The `replace`-mode `edit` instance `pi_edit` must run, when the session
	 * granted `edit` at all.
	 *
	 * `PiEditExecArgs` is that mode's schema verbatim, and the session's own
	 * `edit` may be in a mode whose schema rejects
	 * `old_string`/`new_string` outright. {@link tools} therefore cannot be trusted
	 * for this one frame: a session that starts on another provider keeps its
	 * configured instance in the map (only Cursor sessions move `edit` out), and
	 * switching to Cursor later does not rebuild the roster.
	 */
	getEditReplaceTool?: () => CursorBridgeTool | undefined;
	getToolContext?: () => AgentToolContext | undefined;
	/**
	 * The owning session. Its job manager and agent id scope background
	 * subagents and shells to this session. Unset (advisors), every lifecycle
	 * frame — background spawn, stdin, await, force-background — is refused.
	 */
	toolSession?: ToolSession;
	getJudge?: (purpose: string, settings?: Settings) => Judge | undefined;
	emitEvent?: (event: AgentEvent) => void;
	/**
	 * Whether frames that mutate the filesystem WITHOUT running a registry tool
	 * may do so: the native `delete` frame, and a `read_mcp_resource` carrying
	 * `download_path`. Both write or remove workspace files directly instead of
	 * consulting {@link tools}, so a background read-only advisor could touch
	 * files it was never granted a mutating tool for (issue #5680 review).
	 *
	 * This is a grant, not a policy: it answers "did the session hand this
	 * channel a file-writing tool", which callers derive from their own roster
	 * before any bridge-specific rewriting. A resolver keeps that answer current
	 * when runtime tool selection upgrades a restricted transport. The primary
	 * Cursor session moves `edit` out of {@link tools} and serves it through
	 * {@link getEditReplaceTool}, so reading the map here would deny an edit-only
	 * session. Defaults to allowed to preserve the primary agent's behavior;
	 * callers with a restricted tool set (advisors) opt out. The user's approval
	 * policy is resolved separately, per call.
	 */
	allowDirectFileMutation?: boolean | (() => boolean);
	/**
	 * Mirror Cursor's server-owned todo list into local session state and the
	 * session branch. Cursor resolves `update_todos` / `read_todos` remotely and
	 * emits no local `todo` toolResult, so without this bridge the provider's
	 * list and the local `todo` state diverge silently and reloads lose it.
	 */
	commitTodoPhases?: (phases: TodoPhase[]) => void;
	getTodoPhases?: () => TodoPhase[];
	/**
	 * Build a `grep` tool honoring a frame's own context width and match cap.
	 *
	 * The modern `pi_grep` frame carries both, and the shared `grep` instance
	 * is fixed to the session settings at construction — so without this the
	 * two fields are silently dropped. Callers that cannot supply it keep the
	 * shared instance and the session's defaults.
	 *
	 * The returned tool is executed as-is. Callers whose registry tools carry an
	 * approval wrapper MUST apply the same wrapper here, or a frame supplying
	 * either field silently escapes the approval gate that every other call
	 * goes through.
	 */
	createGrepTool?(options: {
		context?: number;
		contextBefore?: number;
		contextAfter?: number;
		totalMatchLimit?: number;
	}): CursorBridgeTool | undefined;
	/**
	 * The session's live MCP connections, for Cursor's resource frames.
	 *
	 * `list_mcp_resources` / `read_mcp_resource` ask what this client's servers
	 * advertise. Without this the bridge answers an empty catalog and
	 * `not_found`, hiding resources the session is in fact connected to.
	 *
	 * `getServerResources` is async because a server's catalog loads in the
	 * background after its tools register: a frame arriving in that window would
	 * otherwise read the not-yet-populated cache and report an empty catalog,
	 * which is indistinguishable from a server that advertises nothing.
	 */
	mcpResources?: CursorMcpResourceAdapter;
	/**
	 * True only for sessions that can prompt. Print and RPC leave this unset so
	 * ask / plan / mode frames keep the provider's rejection.
	 */
	canPromptUser?: boolean;
	/** Installed by interactive mode after the session exists. */
	getCursorInteractive?: () => CursorInteractiveHost | undefined;
	/**
	 * Where Cursor's agent-store conflict journal and its replay cursor live.
	 * Defaults to the reference client's fixed FUSE paths
	 * ({@link AGENT_STORE_JOURNAL}); only tests point it elsewhere.
	 */
	agentStoreJournal?: AgentStoreJournalPaths;
}

/** Hits a conversation search returns when the frame sets no `limit`. */
const CONVERSATION_SEARCH_DEFAULT_LIMIT = 20;
/** Longest snippet a conversation search hit carries. */
const CONVERSATION_SNIPPET_CHARS = 200;

/**
 * The wire answer for one raw URL read: the HTTP exchange as the read tool
 * recorded it, or an error when no HTTP response arrived.
 */
function fetchResponseFromRead(url: string, toolResult: ToolResultMessage): CursorFetchResponse {
	const text = toolResultText(toolResult);
	const details = toolResult.details as ReadUrlToolDetails | undefined;
	if (toolResult.isError || details?.kind !== "url") return { url, error: text || "Fetch failed" };
	if (details.status === undefined) return { url, error: details.notes.join("; ") || "Fetch failed" };
	// A raw read is the body alone unless the response failed or came back empty: then the status
	// header precedes it, as in a rendered read.
	const headed =
		!details.raw ||
		isFailedReadUrlMethod(details.method) ||
		(text.startsWith("URL: ") && text.endsWith(URL_READ_BODY_SEPARATOR));
	const bodyStart = headed ? text.indexOf(URL_READ_BODY_SEPARATOR) : -1;
	return {
		url,
		content: bodyStart === -1 ? text : text.slice(bodyStart + URL_READ_BODY_SEPARATOR.length),
		statusCode: details.status,
		contentType: details.contentType,
	};
}

function toConversationSearchHit(session: SessionInfo): CursorConversationSearchHit {
	const firstMessage =
		session.firstMessage === "(no messages)" ? "" : session.firstMessage.replace(/\s+/g, " ").trim();
	const snippet =
		firstMessage.length > CONVERSATION_SNIPPET_CHARS
			? `${firstMessage.slice(0, CONVERSATION_SNIPPET_CHARS)}…`
			: firstMessage || undefined;
	return {
		conversationId: session.id,
		title: session.title?.trim() || snippet || session.id,
		updatedAtMs: session.modified.getTime(),
		snippet,
	};
}

interface AgentStoreJournalPaths {
	/** Append-only JSONL of conflict events. */
	eventsPath: string;
	/** The persisted replay position. */
	cursorPath: string;
}

/**
 * Cursor's agent-store conflict journal: its agent-store FUSE runtime appends
 * one JSON event per line, and the reference client (`local-exec` drainer,
 * constants `agent-store-fuse.js`) replays it for `agent_store_conflict_args`,
 * keeping its read position beside it. A host without that store has no
 * journal file, which the reference answers — and so does this — as no events
 * at the unchanged cursor.
 */
const AGENT_STORE_JOURNAL: AgentStoreJournalPaths = {
	eventsPath: "/run/agent-store-fuse/events.jsonl",
	cursorPath: "/run/agent-store-fuse/notice-cursor.json",
};

/** Event kinds the reference replays; other lines are not conflict events. */
const AGENT_STORE_EVENT_KINDS: Record<string, true> = {
	write_conflict: true,
	create_conflict: true,
	truncate_conflict_failed: true,
	conflict_fallback_failed: true,
	quota_exceeded: true,
	gap: true,
};

/** Absolute paths are only reported inside the agent store's mount root. */
const AGENT_STORE_ROOT = "/cursor/stores";

const EMPTY_AGENT_STORE_CURSOR: CursorAgentStoreCursor = { journalEpoch: "", seq: 0, lastEventId: "" };

function stripControlChars(value: string): string {
	let out = "";
	for (const char of value) {
		const code = char.codePointAt(0) ?? 0;
		if (code >= 32 && code !== 127) out += char;
	}
	return out;
}

/** A store-relative path, or `undefined` when it is absolute or escapes the store. */
function agentStoreRelPath(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = stripControlChars(value);
	if (!cleaned || cleaned.startsWith("/")) return undefined;
	const normalized = path.posix.normalize(cleaned);
	if (normalized === "." || normalized.split("/").includes("..")) return undefined;
	return normalized;
}

/** An absolute path under {@link AGENT_STORE_ROOT}, or `undefined`. */
function agentStoreAbsPath(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const cleaned = stripControlChars(value);
	if (!cleaned) return undefined;
	const normalized = path.posix.normalize(cleaned);
	return normalized === AGENT_STORE_ROOT || normalized.startsWith(`${AGENT_STORE_ROOT}/`) ? normalized : undefined;
}

function journalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

/** Wire counters are unsigned 64-bit; a journal number outside that is malformed. */
function journalCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** One journal line as an event; `undefined` for anything malformed or of another kind. */
function parseAgentStoreEvent(line: string): CursorAgentStoreConflictEvent | undefined {
	let raw: unknown;
	try {
		raw = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	const eventId = journalString(record.event_id);
	const journalEpoch = journalString(record.journal_epoch);
	const kind = journalString(record.kind);
	const seq = journalCount(record.seq);
	const tsMs = journalCount(record.ts_ms);
	const v = journalCount(record.v);
	if (
		eventId === undefined ||
		journalEpoch === undefined ||
		kind === undefined ||
		!Object.hasOwn(AGENT_STORE_EVENT_KINDS, kind) ||
		seq === undefined ||
		tsMs === undefined ||
		v === undefined
	) {
		return undefined;
	}
	return {
		v,
		eventId,
		journalEpoch,
		seq,
		tsMs,
		kind,
		storeId: journalString(record.store_id),
		originalRelPath: agentStoreRelPath(record.original_rel_path),
		conflictRelPath: agentStoreRelPath(record.conflict_rel_path),
		originalAbsPath: agentStoreAbsPath(record.original_abs_path),
		conflictAbsPath: agentStoreAbsPath(record.conflict_abs_path),
		preservedBytes: journalCount(record.preserved_bytes),
		scopeKind: journalString(record.scope_kind),
		limitBytes: journalCount(record.limit_bytes),
		usageBytes: journalCount(record.usage_bytes),
	};
}

/**
 * The events after `cursor`, as the reference slices them. The cursor matches
 * the newest event carrying its id, or of its epoch at or below its sequence;
 * everything after that is new. An empty epoch replays the whole journal. A
 * cursor matching nothing in a non-empty journal means events were lost — as
 * does a recorded `gap` event — and `gap` events themselves are not replayed.
 */
function sliceAgentStoreJournal(
	events: readonly CursorAgentStoreConflictEvent[],
	cursor: CursorAgentStoreCursor,
): CursorAgentStoreConflictResponse {
	const positioned = cursor.journalEpoch.length > 0;
	let matched = -1;
	if (positioned) {
		for (let index = events.length - 1; index >= 0; index--) {
			const event = events[index]!;
			if (
				event.eventId === cursor.lastEventId ||
				(event.journalEpoch === cursor.journalEpoch && event.seq <= cursor.seq)
			) {
				matched = index;
				break;
			}
		}
	}
	const pending = positioned ? events.slice(matched + 1) : events;
	const gap = pending.some(event => event.kind === "gap") || (positioned && matched === -1 && events.length > 0);
	const seen = new Set<string>();
	const replayed: CursorAgentStoreConflictEvent[] = [];
	for (const event of pending) {
		if (event.kind === "gap" || seen.has(event.eventId)) continue;
		seen.add(event.eventId);
		replayed.push(event);
	}
	const last = pending.at(-1);
	return {
		events: replayed,
		nextCursor: last ? { journalEpoch: last.journalEpoch, seq: last.seq, lastEventId: last.eventId } : cursor,
		gap,
	};
}

async function readAgentStoreCursor(cursorPath: string): Promise<CursorAgentStoreCursor> {
	let raw: unknown;
	try {
		raw = JSON.parse(await fs.promises.readFile(cursorPath, "utf8"));
	} catch (error) {
		// No cursor yet, or an unreadable one: replay from the start, as the reference does.
		if (isEnoent(error) || error instanceof SyntaxError) return EMPTY_AGENT_STORE_CURSOR;
		throw error;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return EMPTY_AGENT_STORE_CURSOR;
	const record = raw as Record<string, unknown>;
	return {
		// The reference reads either spelling and writes snake_case.
		journalEpoch: journalString(record.journal_epoch) ?? journalString(record.journalEpoch) ?? "",
		seq: journalCount(record.seq) ?? 0,
		lastEventId: journalString(record.last_event_id) ?? journalString(record.lastEventId) ?? "",
	};
}

async function writeAgentStoreCursor(cursorPath: string, cursor: CursorAgentStoreCursor): Promise<void> {
	await fs.promises.mkdir(path.dirname(cursorPath), { recursive: true });
	const tempPath = `${cursorPath}.${process.pid}.tmp`;
	const payload = JSON.stringify({
		journal_epoch: cursor.journalEpoch,
		seq: cursor.seq,
		last_event_id: cursor.lastEventId,
	});
	await fs.promises.writeFile(tempPath, payload, { mode: 0o600 });
	await replaceFileAtomically(tempPath, cursorPath);
}

/**
 * Per-bridge quota-notice state, as the reference drainer keeps it: whether
 * the session wants `quota_exceeded` notices (sticky; last value a frame
 * sent, initially off), and the quota events an implicit-cursor drain passed
 * while it was off, by event id, held for replay once it turns on.
 */
interface AgentStoreQuotaNotices {
	include: boolean;
	readonly deferred: Map<string, CursorAgentStoreConflictEvent>;
}

/**
 * One drain: events after the given cursor (or the persisted one), persisting
 * the new position when `advance` is set and it moved. No journal file means
 * no agent store on this host, answered as no events at the unchanged cursor.
 *
 * Every event in the slice is returned, quota ones included, as the reference
 * does; `include_quota_notices` decides only the hold-back. An implicit-cursor
 * advancing drain (the session's own position) with notices off remembers the
 * quota events it passes; with notices on, held events not already in the
 * slice lead it, and an implicit advancing drain then forgets them.
 */
async function drainAgentStoreJournal(
	journal: AgentStoreJournalPaths,
	quota: AgentStoreQuotaNotices,
	{ cursor: requested, advance, includeQuotaNotices }: CursorAgentStoreConflictRequest,
): Promise<CursorAgentStoreConflictResponse> {
	if (includeQuotaNotices !== undefined) quota.include = includeQuotaNotices;
	const implicit = advance && requested === undefined;
	const cursor = requested ?? (await readAgentStoreCursor(journal.cursorPath));
	let text: string;
	try {
		text = await fs.promises.readFile(journal.eventsPath, "utf8");
	} catch (error) {
		if (isEnoent(error)) return { events: [], nextCursor: cursor, gap: false };
		throw error;
	}
	const events: CursorAgentStoreConflictEvent[] = [];
	for (const line of text.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		const event = parseAgentStoreEvent(trimmed);
		if (event) events.push(event);
	}
	const drained = sliceAgentStoreJournal(events, cursor);
	if (implicit && !quota.include) {
		for (const event of drained.events) {
			if (event.kind === "quota_exceeded") quota.deferred.set(event.eventId, event);
		}
	}
	let flushDeferred = false;
	if (quota.include && quota.deferred.size > 0) {
		const sliced = new Set(drained.events.map(event => event.eventId));
		const held = [...quota.deferred.values()].filter(event => !sliced.has(event.eventId));
		flushDeferred = implicit;
		if (held.length > 0) drained.events = [...held, ...drained.events];
	}
	const moved =
		drained.nextCursor.journalEpoch !== cursor.journalEpoch ||
		drained.nextCursor.seq !== cursor.seq ||
		drained.nextCursor.lastEventId !== cursor.lastEventId;
	if (advance && moved) await writeAgentStoreCursor(journal.cursorPath, drained.nextCursor);
	if (flushDeferred) quota.deferred.clear();
	return drained;
}

/**
 * Write a downloaded resource without following a link at the target.
 *
 * The containment check and the write are separate syscalls, so a link planted
 * at the target in between would redirect the bytes — the check cannot close
 * that window on its own. `O_NOFOLLOW` decides it atomically for symlinks.
 *
 * A hard link needs a second check: it is a regular file that passes both the
 * containment check and `O_NOFOLLOW` while sharing its inode with a file
 * anywhere else on the volume, so truncating it overwrites that file too.
 * `nlink > 1` on the OPEN handle is the test — statting the path first would
 * reintroduce the race the open just closed. Same reasoning, and the same
 * refusal, as `autolearn/managed-skills.ts`.
 *
 * Truncation therefore happens after that check rather than through `O_TRUNC`,
 * which would have already destroyed the contents by the time it ran.
 *
 * Scope: `O_NOFOLLOW` applies to the FINAL component only. A parent directory
 * swapped for an outward symlink between the check and this open is still
 * followed; refusing that needs an `openat`/dirfd walk of every segment, which
 * this does not attempt — an attacker who can rewrite the workspace tree
 * mid-download is already inside the boundary this guard defends.
 *
 * Parent directories are created first, since the frame may name a path whose
 * directories do not exist yet.
 *
 * `O_NONBLOCK` is what keeps the guard below reachable. A write-only open of a
 * FIFO blocks until a reader arrives, so a `download_path` naming one would
 * hang the turn forever WITHOUT the non-regular check ever running — the open
 * itself never returns. Non-blocking turns that into `ENXIO` when no reader is
 * attached, and hands back a descriptor the `isFile()` check refuses when one
 * is. The flag has no effect on regular files, which is every legitimate
 * target.
 */
async function writeWithoutFollowingLinks(absolutePath: string, payload: string | Buffer): Promise<void> {
	await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
	const handle = await fs.promises
		.open(
			absolutePath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		)
		.catch((error: NodeJS.ErrnoException) => {
			// A readerless FIFO. Reported as the refusal it is, rather than the
			// bare "no such device or address" the errno spells out.
			if (error.code === "ENXIO") {
				throw new Error(`Refusing to download onto a special file: ${absolutePath}`);
			}
			throw error;
		});
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) {
			throw new Error(`Refusing to download onto a non-regular file: ${absolutePath}`);
		}
		if (stat.nlink > 1) {
			throw new Error(
				`Refusing to download onto a file with ${stat.nlink} hard links, which would overwrite its other names: ${absolutePath}`,
			);
		}
		await handle.truncate(0);
		await handle.writeFile(payload);
	} finally {
		await handle.close();
	}
}

function createToolResultMessage(
	toolCallId: string,
	toolName: string,
	result: AgentToolResult<unknown>,
	isError: boolean,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: result.content,
		details: result.details,
		isError,
		timestamp: Date.now(),
	};
}

/**
 * Per-call passive-context collector for tools the bridge executes directly.
 * The agent loop never sees these calls, so the bridge installs its own
 * `addAdditionalContext` sink and attaches what the call reported to the
 * result message; `Agent` injects it after the buffered Cursor results.
 *
 * Also sets `rawImages`: both read frames compose `:raw` for gutter-free text,
 * and `read` must still answer an image file with the image. The flag rides on
 * the caller's context only, because a missing context is what lets the
 * extension wrapper fall back to the session's approval settings.
 */
function createBridgeToolContext(
	options: CursorExecBridgeOptions,
	id: string,
	name: string,
	resolvedName: string,
): {
	context: AgentToolContext | undefined;
	attach(message: ToolResultMessage): ToolResultMessage;
} {
	const reported: string[] = [];
	const base = options.getToolContext?.();
	return {
		context: base && {
			...base,
			cursorToolCall: { id, name, resolvedName },
			rawImages: true,
			addAdditionalContext: (value: string) => {
				reported.push(value);
			},
		},
		attach: message => {
			const additionalContext = joinAdditionalContext(reported);
			if (additionalContext !== undefined) {
				(message as ToolResultWithAdditionalContext)[TOOL_RESULT_ADDITIONAL_CONTEXT] = additionalContext;
			}
			return message;
		},
	};
}

function buildToolErrorResult(message: string): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

/**
 * Hand `steeringSignal` to the tool the way the agent loop does. Tools that
 * background on steering (bash's foreground wait) read it from here.
 */
function attachSteeringSignal(
	context: AgentToolContext | undefined,
	toolCallId: string,
	toolName: string,
	steeringSignal: AbortSignal,
): void {
	if (!context) return;
	context.toolCall = {
		...(context.toolCall ?? {
			batchId: toolCallId,
			index: 0,
			total: 1,
			toolCalls: [{ id: toolCallId, name: toolName }],
		}),
		steeringSignal,
	};
}

/**
 * Validate `toolArgs` and run `tool` under the bridge context. A thrown error becomes an error result, and a result
 * flagged `isError` counts as one.
 */
function runBridgedTool(
	tool: CursorBridgeTool,
	toolCallId: string,
	toolName: string,
	toolArgs: Record<string, unknown>,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	context: AgentToolContext | undefined,
): BridgedToolResult | Promise<BridgedToolResult> {
	try {
		const validatedArgs = validateAgentToolArguments(tool, {
			type: "toolCall",
			id: toolCallId,
			name: toolName,
			arguments: toolArgs,
		});
		return Promise.resolve(tool.execute(toolCallId, validatedArgs, undefined, onUpdate, context)).then(
			result => ({ result, isError: result.isError === true }),
			bridgedToolFailure,
		);
	} catch (error) {
		return bridgedToolFailure(error);
	}
}

interface BridgedToolResult {
	result: AgentToolResult<unknown>;
	isError: boolean;
}

function bridgedToolFailure(error: unknown): BridgedToolResult {
	return { result: buildToolErrorResult(error instanceof Error ? error.message : String(error)), isError: true };
}

function buildUnavailableToolResult(
	options: CursorExecBridgeOptions,
	toolCallId: string,
	toolName: string,
): ToolResultMessage {
	const names = [...options.tools.keys()];
	const shown = names.slice(0, 12).join(", ") || "none";
	const extra = names.length > 12 ? ` and ${names.length - 12} more` : "";
	const result = buildToolErrorResult(
		`Tool "${toolName}" not available to this agent; calling it again fails the same way. Use one of: ${shown}${extra}.`,
	);
	return createToolResultMessage(toolCallId, toolName, result, true);
}

async function executeTool(
	options: CursorExecBridgeOptions,
	toolName: string,
	toolCallId: string,
	args: Record<string, unknown>,
	overrideTool?: CursorBridgeTool,
	execution?: CursorMcpExecution,
): Promise<ToolResultMessage> {
	const tool = overrideTool ?? options.getExecutableTool?.(toolName) ?? options.tools.get(toolName);
	if (!tool) {
		return buildUnavailableToolResult(options, toolCallId, toolName);
	}

	// Same rule as synthesizeCursorExecToolCall: optional kwargs must be absent,
	// not `undefined`, or ArkType validation rejects the call.
	const toolArgs = omitUndefinedArgs(args);

	options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });

	let result: AgentToolResult<unknown>;
	let isError = false;

	const onUpdate: AgentToolUpdateCallback<unknown> | undefined =
		options.emitEvent || execution?.onUpdate
			? partialResult => {
					execution?.onUpdate?.(partialResult);
					if (!options.emitEvent) return;
					const sanitizedResult: AgentToolResult<unknown> = {
						content: sanitizedContent(partialResult.content),
						details: partialResult.details,
					};
					options.emitEvent({
						type: "tool_execution_update",
						toolCallId,
						toolName,
						args: toolArgs,
						partialResult: sanitizedResult,
					});
				}
			: undefined;

	const bridgeContext = createBridgeToolContext(options, toolCallId, toolName, tool.name);
	const externalSignal = execution?.signal;
	const steeringSignal = execution?.steeringSignal;
	let signal = externalSignal;
	let onExternalAbort: (() => void) | undefined;
	let onSteeringAbort: (() => void) | undefined;
	try {
		const validatedArgs = validateAgentToolArguments(tool, {
			type: "toolCall",
			id: toolCallId,
			name: toolName,
			arguments: toolArgs,
		});
		if (steeringSignal) {
			let interruptible = tool.interruptible === true;
			if (typeof tool.interruptible === "function") {
				try {
					interruptible = tool.interruptible(validatedArgs);
				} catch {
					// Match the agent loop: a failed policy must not interrupt side effects.
					interruptible = false;
				}
			}
			attachSteeringSignal(bridgeContext.context, toolCallId, toolName, steeringSignal);
			if (interruptible) {
				const controller = new AbortController();
				signal = controller.signal;
				if (externalSignal) {
					onExternalAbort = () => controller.abort(externalSignal.reason);
					if (externalSignal.aborted) onExternalAbort();
					else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
				}
				onSteeringAbort = () => controller.abort(TOOL_INTERRUPT_ABORT_REASON);
				if (steeringSignal.aborted) onSteeringAbort();
				else steeringSignal.addEventListener("abort", onSteeringAbort, { once: true });
			}
		}
		// Cancellation must not launch a fresh side effect, even if it ignores its signal.
		externalSignal?.throwIfAborted();
		result = await tool.execute(
			toolCallId,
			validatedArgs,
			signal,
			onUpdate,
			execution?.forceForeground ? foregroundTaskContext(bridgeContext.context) : bridgeContext.context,
		);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result = buildToolErrorResult(message);
		isError = true;
	} finally {
		if (onExternalAbort) externalSignal?.removeEventListener("abort", onExternalAbort);
		if (onSteeringAbort) steeringSignal?.removeEventListener("abort", onSteeringAbort);
	}
	isError ||= result.isError === true;

	const sanitizedFinalResult: AgentToolResult<unknown> = {
		content: sanitizedContent(result.content),
		details: result.details,
	};
	options.emitEvent?.({ type: "tool_execution_end", toolCallId, toolName, result: sanitizedFinalResult, isError });

	return bridgeContext.attach(createToolResultMessage(toolCallId, toolName, result, isError));
}

/** Tool result content as `executeTool` emits it: text passed through `sanitizeText`. */
function sanitizedContent(content: ToolResultMessage["content"]): ToolResultMessage["content"] {
	return content.map(c => (c.type === "text" ? { ...c, text: sanitizeText(c.text) } : c));
}

/** Bridge options whose tool runs surface no call of their own. */
function withoutEvents(options: CursorExecBridgeOptions): CursorExecBridgeOptions {
	return { ...options, emitEvent: undefined };
}

/**
 * Writes a native StrReplace or Write back as its `edit` card's result: the
 * diff against the file as it was, not a `write` call of its own.
 */
async function materializeEdit(
	options: CursorExecBridgeOptions,
	toolCallId: string,
	pathArg: string,
	content: string,
): Promise<ToolResultMessage> {
	const cwd = options.getCwd?.() ?? options.cwd;
	const internalUrl = isInternalUrlPath(pathArg);
	const absolutePath = internalUrl ? undefined : resolveToCwd(pathArg, cwd);
	let before: string | undefined;
	if (absolutePath !== undefined) {
		try {
			before = await fs.promises.readFile(absolutePath, "utf8");
		} catch (error) {
			if (isEnoent(error)) before = "";
		}
	}
	const written = await executeTool(withoutEvents(options), "write", toolCallId, { path: pathArg, content });
	const result: ToolResultMessage = { ...written, toolName: "edit" };
	if (!written.isError && absolutePath !== undefined) {
		const writeDetails =
			typeof written.details === "object" && written.details !== null ? written.details : undefined;
		const resolvedPath =
			writeDetails && "resolvedPath" in writeDetails && typeof writeDetails.resolvedPath === "string"
				? writeDetails.resolvedPath
				: absolutePath;
		const checkoutNotice = createCheckoutNotice(cwd)?.({ path: resolvedPath, followSymlinks: true });
		if (before !== undefined) {
			// `write` restores the file's CRLF and BOM, so compare both sides as `edit` does.
			const { diff, firstChangedLine } = editDiffString(
				normalizeToLF(stripBom(before).text),
				normalizeToLF(stripBom(content).text),
				resolvedPath,
			);
			const details: EditToolDetails = {
				...writeDetails,
				diff,
				firstChangedLine,
				path: resolvedPath,
				...(checkoutNotice ? { checkoutNotice } : {}),
			};
			result.details = details;
		} else if (checkoutNotice) {
			const details: EditToolDetails = { ...writeDetails, diff: "", path: resolvedPath, checkoutNotice };
			result.details = details;
		}
		if (checkoutNotice) {
			result.content = [...result.content, { type: "text", text: checkoutNotice }];
		}
	}
	options.emitEvent?.({
		type: "tool_execution_end",
		toolCallId,
		toolName: "edit",
		result: { content: sanitizedContent(result.content), details: result.details },
		isError: result.isError,
	});
	return result;
}

function allowsDirectFileMutation(options: CursorExecBridgeOptions): boolean {
	const grant = options.allowDirectFileMutation;
	return typeof grant === "function" ? grant() : grant !== false;
}

/**
 * Resolve the user's policy for a frame that mutates the filesystem directly.
 *
 * The native `delete` and `read_mcp_resource` download frames both bypass the
 * registry, so no approval wrapper sits in front of them. `write` is the tier
 * a file creation or removal belongs to. Returns `null` when the call may
 * proceed, or the refusal text to answer with.
 */
async function refuseByWritePolicy(
	options: CursorExecBridgeOptions,
	toolName: string,
	pathArg: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const context = options.getToolContext?.();
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
	const approval = resolveApproval(
		{ name: toolName, approval: "write" },
		{ path: pathArg },
		approvalMode,
		userPolicies,
		getApprovalGrants(context?.settings?.getAgentDir(), context?.sessionManager?.getSessionId()),
	);
	let policy: "allow" | "prompt" = "prompt";
	if (approval.policy === "allow") {
		// The frame names its file only in `pathArg`, so the restriction check keys it here.
		const cwd = options.getCwd?.() ?? options.cwd;
		const target = approvalTargetKey(cwd, pathArg);
		const restriction = restrictedFolderReason(
			{ name: toolName, approvalCacheTargets: () => (target === undefined ? undefined : [target]) },
			undefined,
			approvalRestrictions(context?.settings, cwd),
		);
		if (restriction === undefined) policy = "allow";
	} else if (approval.policy === "deny") {
		return `Tool "${toolName}" is blocked by user policy.`;
	}
	const settings = context?.settings;
	if (settings && cfgToolInterceptorEnabled.get(settings)) {
		const interception = await untilAborted(signal, () =>
			checkToolInterception(
				toolName,
				{ path: pathArg },
				{
					availableTools: context?.toolNames ?? [],
					policy,
					rules: cfgToolInterceptorRules.get(settings),
					judge: () => options.getJudge?.("tool-interceptor", settings),
					timeoutMs: cfgJudgmentAttemptTimeoutMs.get(settings),
					warnScope: settings,
					signal,
				},
			),
		);
		if (interception.block) {
			return formatInterceptionDenyReason(interception) ?? `Tool "${toolName}" was intercepted.`;
		}
	}
	if (policy === "allow") return null;
	return `Tool "${toolName}" requires approval, which this channel cannot request.`;
}

async function executeDelete(
	options: CursorExecBridgeOptions,
	pathArg: string,
	toolCallId: string,
	signal?: AbortSignal,
) {
	const toolName = "delete";

	if (!allowsDirectFileMutation(options)) {
		return buildUnavailableToolResult(options, toolCallId, toolName);
	}

	// Unlike every other frame, this one mutates the filesystem directly instead
	// of running a registry tool, so no approval wrapper sits in front of it.
	// `allowDirectFileMutation` answers "was a mutating tool granted", which is a
	// different question from "does the user's policy allow this call" — without
	// this, a configured `deny` or an `always-ask` session still lost the file.
	const refusal = await refuseByWritePolicy(options, toolName, pathArg, signal);
	if (refusal) {
		return createToolResultMessage(toolCallId, toolName, buildToolErrorResult(refusal), true);
	}

	options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: { path: pathArg } });

	const absolutePath = resolveToCwd(pathArg, options.getCwd?.() ?? options.cwd);
	let isError = false;
	let result: AgentToolResult<unknown>;

	try {
		if (signal?.aborted) {
			throw new Error("Delete operation cancelled");
		}
		let fileStat: fs.Stats | undefined;
		try {
			fileStat = fs.statSync(absolutePath);
		} catch {
			throw new Error(`File not found: ${pathArg}`);
		}
		if (!fileStat.isFile()) {
			throw new Error(`Path is not a file: ${pathArg}`);
		}
		if (signal?.aborted) {
			throw new Error("Delete operation cancelled");
		}

		fs.rmSync(absolutePath);
		const sizeText = fileStat.size ? ` (${fileStat.size} bytes)` : "";
		const message = `Deleted ${pathArg}${sizeText}`;
		result = { content: [{ type: "text", text: message }], details: { fileSize: fileStat.size } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result = buildToolErrorResult(message);
		isError = true;
	}

	options.emitEvent?.({ type: "tool_execution_end", toolCallId, toolName, result, isError });
	return createToolResultMessage(toolCallId, toolName, result, isError);
}

async function resolveCursorReadOffset(
	options: CursorExecBridgeOptions,
	readPath: string,
	offset?: number,
): Promise<number | undefined> {
	if (offset === undefined || offset >= 0) return offset;
	try {
		const cwd = options.getCwd?.() ?? options.cwd;
		const { path: filePath } = await splitPathAndSelPreferringLiteral(readPath, cwd);
		const absolutePath = await resolveReadPath(filePath, cwd);
		const handle = await fs.promises.open(absolutePath, "r");
		try {
			const stat = await handle.stat();
			if (!stat.isFile()) return offset;
			const chunk = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
			let lines = stat.size > 0 ? 1 : 0;
			let position = 0;
			let endsWithNewline = false;
			while (position < stat.size) {
				const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - position), position);
				if (bytesRead === 0) break;
				for (let i = 0; i < bytesRead; i++) {
					if (chunk[i] === 10) lines++;
				}
				endsWithNewline = chunk[bytesRead - 1] === 10;
				position += bytesRead;
			}
			if (endsWithNewline) lines--;
			return Math.max(1, lines + Math.floor(offset) + 1);
		} finally {
			await handle.close();
		}
	} catch {
		return offset;
	}
}

function decodeToolCallId(toolCallId?: string): string {
	return toolCallId && toolCallId.length > 0 ? toolCallId : randomUUID();
}

function decodeMcpArgs(rawArgs: Record<string, Uint8Array>): Record<string, unknown> {
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(rawArgs)) {
		const text = new TextDecoder().decode(value);
		try {
			decoded[key] = JSON.parse(text);
		} catch {
			decoded[key] = text;
		}
	}
	return decoded;
}

/** The arguments an MCP call will execute with: the provider's decoded map, or the raw wire map decoded here. */
function mcpCallArgs(call: CursorMcpCall): Record<string, unknown> {
	return Object.keys(call.args ?? {}).length > 0 ? call.args : decodeMcpArgs(call.rawArgs ?? {});
}

/**
 * The tool an MCP call will actually run.
 *
 * One resolution for execution, approval preflight, and exec ordering: a
 * replace-shaped edit (an injected StrReplace name, or `edit` carrying
 * replacement fields) runs the replace-mode instance, and every other call
 * runs its execution override or registry tool. Classifying or approving by
 * the frame's name instead would judge a different tool than the one that
 * executes.
 */
function resolveMcpTool(
	options: CursorExecBridgeOptions,
	toolName: string,
	args: Record<string, unknown>,
): { tool: CursorBridgeTool | undefined; preferReplace: boolean } {
	const preferReplace = cursorMcpPrefersReplaceEdit(toolName, args);
	const tool = preferReplace
		? options.getEditReplaceTool?.()
		: (options.getExecutableTool?.(toolName) ?? options.tools.get(toolName));
	return { tool, preferReplace };
}

function formatMcpToolErrorMessage(toolName: string, availableTools: string[]): string {
	const list = availableTools.length > 0 ? availableTools.join(", ") : "none";
	return `MCP tool "${toolName}" not found. Available tools: ${list}`;
}

/**
 * One-line summary for the synthesized todo result. Cursor's server-resolved
 * call produces no local tool output, but the transcript entry still needs
 * text content alongside the phases the UI renders.
 */
function formatTodoSyncSummary(phases: TodoPhase[]): string {
	const tasks = phases.flatMap(phase => phase.tasks);
	if (tasks.length === 0) return "No todos";
	const done = tasks.filter(task => task.status === "completed").length;
	return `${done}/${tasks.length} tasks completed`;
}

/**
 * Persisted result for a server-resolved todo call.
 *
 * `details` is only attached for an authoritative snapshot, and then
 * `details.phases` is load-bearing rather than decoration: `todoToolRenderer`
 * rebuilds the rendered list exclusively from it, so a mirrored update that
 * omitted it would replay as `Todo 0 tasks` after a reload.
 *
 * A refusal or a server error carries no `details`. Echoing the current phases
 * there would replay a call that changed nothing as if it had re-asserted the
 * whole list — and `event-controller` feeds `details.phases` straight into
 * `setTodos`, so a refused `read_todos` would overwrite live UI state.
 */
function buildTodoSyncResult(
	toolCallId: string,
	phases: TodoPhase[] | undefined,
	error: string | null,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "todo",
		content: [
			{ type: "text", text: error ?? (phases ? formatTodoSyncSummary(phases) : "Todo snapshot not mirrored") },
		],
		details: phases ? { phases, storage: "session" } : undefined,
		isError: error !== null,
		timestamp: Date.now(),
	};
}

export class CursorExecHandlers implements ICursorExecHandlers {
	readonly subagent: NonNullable<ICursorExecHandlers["subagent"]>;
	askQuestion?: ICursorExecHandlers["askQuestion"];
	switchMode?: ICursorExecHandlers["switchMode"];
	createPlan?: ICursorExecHandlers["createPlan"];
	subagentAwait?: ICursorExecHandlers["subagentAwait"];
	forceBackgroundSubagent?: ICursorExecHandlers["forceBackgroundSubagent"];
	backgroundShellSpawn?: ICursorExecHandlers["backgroundShellSpawn"];
	writeShellStdin?: ICursorExecHandlers["writeShellStdin"];
	forceBackgroundShell?: ICursorExecHandlers["forceBackgroundShell"];
	backgroundedShell?: ICursorExecHandlers["backgroundedShell"];
	/** Running foreground shell calls force-background can target, by tool call id. */
	readonly #foregroundShells = new Map<string, { steer: AbortController; settled: Promise<ToolResultMessage> }>();
	/** Shells this session spawned or backgrounded, by Cursor's numeric shell id. */
	readonly #shells = new Map<number, CursorShellEntry>();
	#nextShellId = 1;
	/** Running foreground subagents force-background can target, by tool call id. */
	readonly #foregroundSubagents = new Map<string, { jobId: string; forced: boolean; background: () => void }>();
	/** Subagents moved to the background, by the job id their await addresses. */
	readonly #backgroundSubagents = new Map<string, Promise<CursorSubagentFinal>>();
	#fallbackTerminalsFolder: string | undefined;
	/** Whether the temp fallback folder was created and its removal registered. */
	#fallbackTerminalsCreated = false;
	/** Tail of the serialized agent-store journal drains. */
	#agentStoreDrain: Promise<void> = Promise.resolve();
	/** Quota-notice preference and held quota events, across this bridge's drains. */
	readonly #agentStoreQuota: AgentStoreQuotaNotices = { include: false, deferred: new Map() };

	constructor(private options: CursorExecBridgeOptions) {
		this.subagent = request => this.#runSubagent(request);
		if (options.canPromptUser) {
			this.askQuestion = request => this.#askQuestion(request);
			this.switchMode = request => this.#switchMode(request);
			this.createPlan = request => this.#createPlan(request);
		}
		// Lifecycle frames act on session-owned jobs and services; a bridge
		// without its session (advisors) keeps the provider's refusals.
		if (options.toolSession) {
			this.subagentAwait = request => this.#awaitSubagent(request);
			this.forceBackgroundSubagent = async toolCallId => this.#forceBackgroundSubagent(toolCallId);
			this.backgroundShellSpawn = request => this.#spawnBackgroundShell(request);
			this.writeShellStdin = request => this.#writeShellStdin(request);
			this.forceBackgroundShell = toolCallId => this.#forceBackgroundShell(toolCallId);
			this.backgroundedShell = toolCallId => this.#backgroundedShell(toolCallId);
		}
	}

	/**
	 * Where background shells' `<shellId>.txt` output files live: the
	 * session's artifacts folder, else a per-bridge temp folder. Unset without
	 * a session, which spawns no background shells.
	 */
	get terminalsFolder(): string | undefined {
		const session = this.options.toolSession;
		if (!session) return undefined;
		const artifactsDir = session.getArtifactsDir?.();
		if (artifactsDir) return path.join(artifactsDir, "cursor-terminals");
		this.#fallbackTerminalsFolder ??= path.join(os.tmpdir(), `omp-cursor-terminals-${randomUUID()}`);
		return this.#fallbackTerminalsFolder;
	}

	/**
	 * Create {@link terminalsFolder} and move {@link #nextShellId} past every
	 * `<id>.txt` already in it — a resumed session's folder holds an earlier
	 * process's shells, whose files must never be taken over by a new shell.
	 * The temp fallback is removed when the session is disposed.
	 */
	async #prepareTerminalsFolder(): Promise<string> {
		const folder = this.terminalsFolder;
		if (!folder) throw new Error("Background shells are not available in this session");
		await fs.promises.mkdir(folder, { recursive: true });
		if (folder === this.#fallbackTerminalsFolder && !this.#fallbackTerminalsCreated) {
			this.#fallbackTerminalsCreated = true;
			this.options.toolSession?.registerDisposeCallback?.(() => {
				void fs.promises.rm(folder, { recursive: true, force: true }).catch(() => undefined);
			});
		}
		for (const entry of await fs.promises.readdir(folder)) {
			const match = /^(\d+)\.txt$/.exec(entry);
			if (match) this.#nextShellId = Math.max(this.#nextShellId, Number(match[1]) + 1);
		}
		return folder;
	}

	/**
	 * Modern Cursor builds paginate the legacy `read` frame with
	 * `offset`/`limit`, exactly as `pi_read` does. Dropping them returns the
	 * whole file (or its own truncation) for every page, so a model walking a
	 * large file never advances. Composed with the same helper, so both frames
	 * translate a range identically.
	 */
	async read(args: Parameters<NonNullable<ICursorExecHandlers["read"]>>[0], frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const composed = piReadPath(
			args.path,
			await resolveCursorReadOffset(this.options, args.path, args.offset),
			args.limit,
		);
		// A present `limit: 0` asks for zero lines; no selector expresses that.
		if (composed === null) {
			return createToolResultMessage(toolCallId, "read", { content: [{ type: "text", text: "" }] }, false);
		}
		const options = frame?.editMaterialization ? withoutEvents(this.options) : this.options;
		return await executeTool(options, "read", toolCallId, { path: composed });
	}

	async ls(args: Parameters<NonNullable<ICursorExecHandlers["ls"]>>[0]) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		// Redirect ls to read tool, which handles directories
		const toolResultMessage = await executeTool(this.options, "read", toolCallId, { path: args.path });
		return toolResultMessage;
	}

	/**
	 * Modern Cursor builds paginate this frame with `offset`. The local `grep`
	 * paginates by file through `skip`, which is the same unit its own
	 * "use skip=N for the next page" advice counts in — so an unforwarded
	 * offset re-runs the identical search and returns page one forever.
	 */
	async grep(args: Parameters<NonNullable<ICursorExecHandlers["grep"]>>[0]) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const searchPath = args.glob ? `${args.path || "."}/${args.glob}` : args.path || ".";
		const scoped = this.options.createGrepTool?.({
			contextBefore: args.contextBefore ?? args.context ?? 0,
			contextAfter: args.contextAfter ?? args.context ?? 0,
		});
		const toolResultMessage = await executeTool(
			this.options,
			"grep",
			toolCallId,
			{
				pattern: args.pattern,
				path: searchPath,
				case: args.caseInsensitive === true ? false : undefined,
				skip: piGrepSkip(args.offset),
			},
			scoped,
		);
		return toolResultMessage;
	}

	async write(args: Parameters<NonNullable<ICursorExecHandlers["write"]>>[0], frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const content = args.fileText ?? new TextDecoder().decode(args.fileBytes ?? new Uint8Array());
		if (frame?.editMaterialization) return await materializeEdit(this.options, toolCallId, args.path, content);
		const toolResultMessage = await executeTool(this.options, "write", toolCallId, {
			path: args.path,
			content,
		});
		return toolResultMessage;
	}

	/** Ends the live card of a native StrReplace or Write the server completed without writing. */
	editSettled(result: ToolResultMessage): void {
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: "edit",
			result: { content: sanitizedContent(result.content), details: result.details },
			isError: result.isError,
		});
	}

	async delete(args: Parameters<NonNullable<ICursorExecHandlers["delete"]>>[0], frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const toolResultMessage = await executeDelete(this.options, args.path, toolCallId, frame?.signal);
		return toolResultMessage;
	}

	async shell(args: Parameters<NonNullable<ICursorExecHandlers["shell"]>>[0]) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const timeoutSeconds = shellDeadlineSeconds(args);
		return await this.#runForegroundShell(toolCallId, steeringSignal =>
			executeTool(
				this.options,
				"bash",
				toolCallId,
				{
					command: args.command,
					cwd: args.workingDirectory || undefined,
					timeout: timeoutSeconds,
				},
				undefined,
				{ steeringSignal },
			),
		);
	}

	async shellStream(
		args: Parameters<NonNullable<ICursorExecHandlers["shellStream"]>>[0],
		callbacks: CursorShellStreamCallbacks,
	) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		return await this.#runForegroundShell(toolCallId, steeringSignal =>
			this.#streamShell(toolCallId, args, callbacks, steeringSignal),
		);
	}

	async #streamShell(
		toolCallId: string,
		args: Parameters<NonNullable<ICursorExecHandlers["shellStream"]>>[0],
		callbacks: CursorShellStreamCallbacks,
		steeringSignal: AbortSignal | undefined,
	): Promise<ToolResultMessage> {
		const toolName = "bash";
		const tool = this.options.tools.get(toolName);
		if (!tool) {
			return buildUnavailableToolResult(this.options, toolCallId, toolName);
		}

		const timeoutSeconds = shellDeadlineSeconds(args);
		const toolArgs = omitUndefinedArgs({
			command: args.command,
			cwd: args.workingDirectory || undefined,
			timeout: timeoutSeconds,
		});

		this.options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });

		let rawText = "";
		let sanitizedRawText = "";
		let streamedSanitizedText = "";
		let canStreamSanitizedDelta = true;
		const onUpdate: AgentToolUpdateCallback<unknown> = partialResult => {
			const newRawText = partialResult.content.map(c => (c.type === "text" ? c.text : "")).join("");
			if (newRawText === rawText) {
				return;
			}
			rawText = newRawText;
			sanitizedRawText = sanitizeText(newRawText);
			const sanitizedPartialResult: AgentToolResult<unknown> = {
				content: [{ type: "text" as const, text: sanitizedRawText }],
				details: partialResult.details,
			};
			this.options.emitEvent?.({
				type: "tool_execution_update",
				toolCallId,
				toolName,
				args: toolArgs,
				partialResult: sanitizedPartialResult,
			});
			if (!canStreamSanitizedDelta) {
				return;
			}
			if (sanitizedRawText.startsWith(streamedSanitizedText)) {
				const sanitizedDelta = sanitizedRawText.slice(streamedSanitizedText.length);
				streamedSanitizedText = sanitizedRawText;
				if (sanitizedDelta) {
					callbacks.onStdout(sanitizedDelta);
				}
				return;
			}
			// Cursor's shell-stream callback is append-only. Once the sanitized snapshot
			// stops being a prefix extension, we can no longer repair the stream safely.
			// Keep emitting full snapshots via tool_execution_update, but stop stdout deltas.
			canStreamSanitizedDelta = false;
		};

		const bridgeContext = createBridgeToolContext(this.options, toolCallId, toolName, tool.name);
		if (steeringSignal) attachSteeringSignal(bridgeContext.context, toolCallId, toolName, steeringSignal);
		const outcome = runBridgedTool(tool, toolCallId, toolName, toolArgs, onUpdate, bridgeContext.context);
		const { result, isError } = outcome instanceof Promise ? await outcome : outcome;

		// onUpdate may not fire for every chunk — flush any remaining output
		// from the final result that wasn't already streamed.
		const finalRawText = result.content.map(c => (c.type === "text" ? c.text : "")).join("");
		if (finalRawText !== rawText) {
			rawText = finalRawText;
			sanitizedRawText = sanitizeText(finalRawText);
		}
		if (canStreamSanitizedDelta && sanitizedRawText.startsWith(streamedSanitizedText)) {
			const finalDelta = sanitizedRawText.slice(streamedSanitizedText.length);
			streamedSanitizedText = sanitizedRawText;
			if (finalDelta) {
				callbacks.onStdout(finalDelta);
			}
		}

		const sanitizedFinalResult: AgentToolResult<unknown> = {
			content: sanitizedContent(result.content),
			details: result.details,
		};
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result: sanitizedFinalResult,
			isError,
		});
		return bridgeContext.attach(createToolResultMessage(toolCallId, toolName, result, isError));
	}

	/**
	 * Run one foreground shell call where {@link forceBackgroundShell} can
	 * reach it. Bash's foreground wait already backgrounds on its steering
	 * signal; firing it is the force. Only a session whose bash runs foreground
	 * calls as jobs (a job manager with room, auto-background on) exposes the
	 * call to force at all. A call that returns as a running job — forced, or
	 * by bash's own wait limit — is adopted under a numeric shell id once its
	 * terminal file exists.
	 */
	async #runForegroundShell(
		toolCallId: string,
		run: (steeringSignal: AbortSignal | undefined) => Promise<ToolResultMessage>,
	): Promise<ToolResultMessage> {
		const session = this.options.toolSession;
		if (!session) return await run(undefined);
		const manager = session.asyncJobManager;
		const steer = manager && !manager.atCapacity ? new AbortController() : undefined;
		const settled = run(steer?.signal).then(async message => {
			const job = (message.details as { async?: { state?: string; jobId?: string } } | undefined)?.async;
			if (!message.isError && job?.state === "running" && job.jobId) {
				await this.#adoptBackgroundedJob(toolCallId, job.jobId, steer?.signal.aborted ? "user" : "timeout");
			}
			return message;
		});
		if (!steer) return await settled;
		this.#foregroundShells.set(toolCallId, { steer, settled });
		try {
			return await settled;
		} finally {
			this.#foregroundShells.delete(toolCallId);
		}
	}

	/**
	 * Give a foreground call bash moved into job `jobId` its shell id and
	 * terminal file. Jobs keep no log file, so `<shellId>.txt` mirrors the
	 * job's live output tail while it runs and its final output once it
	 * settles. Not adopted when that file cannot be written: the call then
	 * answers as the plain result it is (naming `proc://<jobId>`), never as a
	 * shell whose promised output file does not exist.
	 */
	async #adoptBackgroundedJob(toolCallId: string, jobId: string, reason: "user" | "timeout"): Promise<void> {
		const job = this.options.toolSession?.asyncJobManager?.getJob(jobId);
		if (!job) return;
		// Final text once settled, else the live tail bash reports per chunk.
		const currentOutput = (): string => {
			const live = job.latestDetails?.output;
			return job.resultText ?? job.errorText ?? (typeof live === "string" ? live : "");
		};
		let written = currentOutput();
		let target: { shellId: number; file: string };
		try {
			const folder = await this.#prepareTerminalsFolder();
			const id = this.#nextShellId++;
			target = { shellId: id, file: path.join(folder, `${id}.txt`) };
			await Bun.write(target.file, written);
		} catch (error) {
			logger.warn("Cursor backgrounded shell output file failed", { toolCallId, jobId, error: String(error) });
			return;
		}
		const { shellId, file } = target;
		// Writes are chained so the final output always lands last.
		let writes = Promise.resolve();
		const refresh = (): void => {
			const next = currentOutput();
			if (next === written) return;
			written = next;
			writes = writes.then(() =>
				Bun.write(file, next).then(
					() => undefined,
					error => logger.warn("Cursor shell output refresh failed", { shellId, error: String(error) }),
				),
			);
		};
		const timer = setInterval(refresh, JOB_TERMINAL_REFRESH_MS);
		timer.unref?.();
		void job.promise.finally(() => {
			clearInterval(timer);
			refresh();
		});
		this.#shells.set(shellId, { kind: "job", toolCallId, shell: { shellId, output: written, reason } });
	}

	#backgroundedShell(toolCallId: string): CursorBackgroundedShell | undefined {
		for (const entry of this.#shells.values()) {
			if (entry.kind === "job" && entry.toolCallId === toolCallId) return entry.shell;
		}
		return undefined;
	}

	/**
	 * Force a running foreground shell into the background. `null` at once
	 * when the call is unknown or not backgroundable (no job manager, cap
	 * reached at its start, auto-background off), and after a short grace when
	 * bash did not answer the steer with a background job — a command that
	 * cannot move keeps running in the foreground instead of this waiting for
	 * it to finish.
	 */
	async #forceBackgroundShell(toolCallId: string): Promise<CursorBackgroundedShell | null> {
		const running = this.#foregroundShells.get(toolCallId);
		if (!running) return null;
		running.steer.abort();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const returned = await Promise.race([
				running.settled.then(() => true),
				new Promise<false>(resolve => {
					timer = setTimeout(() => resolve(false), FORCE_BACKGROUND_SHELL_GRACE_MS);
				}),
			]);
			// Returned but not adopted: it finished before bash could background it.
			return returned ? (this.#backgroundedShell(toolCallId) ?? null) : null;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Start the command as a supervised service through the session's own
	 * `bash` tool, so approval and the service owner match any other launch.
	 * Its log is linked as `<terminalsFolder>/<shellId>.txt`, where the server
	 * sends the model to read background output. A shell whose output file
	 * cannot be linked is stopped and reported as a failed spawn.
	 */
	async #spawnBackgroundShell(
		request: CursorBackgroundShellSpawnRequest,
	): Promise<CursorBackgroundShellSpawnResponse> {
		const session = this.options.toolSession;
		if (!session) return { error: "Background shells are not available in this session" };
		let folder: string;
		try {
			folder = await this.#prepareTerminalsFolder();
		} catch (error) {
			return { error: `Background shell output folder unavailable: ${String(error)}` };
		}
		const shellId = this.#nextShellId++;
		// Services share one project broker and a start replaces a same-named
		// service, so the name must not collide with another session's shell.
		const name = `cursor-${shellId}-${randomUUID().slice(0, 8)}`;
		const message = await executeTool(this.options, "bash", request.toolCallId, {
			command: request.command,
			cwd: request.workingDirectory || undefined,
			name,
		});
		const service = (message.details as { service?: { name?: string; pid?: number } } | undefined)?.service;
		if (message.isError || service?.name !== name) {
			return { error: toolResultText(message) || "Background shell did not start" };
		}
		try {
			const logPath = await serviceLogPath(session, name);
			if (!logPath) throw new Error(`service ${name} is not known to the daemon`);
			await fs.promises.symlink(logPath, path.join(folder, `${shellId}.txt`));
		} catch (error) {
			await stopService(session, name).catch(stopError =>
				logger.warn("Cursor background shell stop failed", { shellId, name, error: String(stopError) }),
			);
			return { error: `Background shell output file could not be created: ${String(error)}` };
		}
		this.#shells.set(shellId, { kind: "service", name });
		return { shellId, pid: service.pid };
	}

	/**
	 * Send `chars` exactly — no Enter appended — through `write
	 * proc://<service>/raw`, the session's own stdin route, so it passes the
	 * same approval as any other process input. A shell backgrounded from a
	 * foreground call is a bash job whose pipes were never exposed, so it has
	 * no stdin to write.
	 */
	async #writeShellStdin(request: { shellId: number; chars: string }): Promise<CursorWriteShellStdinResponse> {
		const session = this.options.toolSession;
		const shell = this.#shells.get(request.shellId);
		if (!session || !shell) return { error: `Unknown shell ${request.shellId}` };
		if (shell.kind === "job") {
			return {
				error: `Shell ${request.shellId} was backgrounded from a foreground command and has no stdin`,
			};
		}
		const logPath = await serviceLogPath(session, shell.name);
		const lengthBefore = logPath
			? await fs.promises.stat(logPath).then(
					stat => stat.size,
					() => 0,
				)
			: 0;
		const message = await executeTool(this.options, "write", randomUUID(), {
			path: `proc://${shell.name}/raw`,
			content: request.chars,
		});
		if (message.isError) return { error: toolResultText(message) || `Could not write to shell ${request.shellId}` };
		return { shellId: request.shellId, terminalFileLengthBeforeInputWritten: lengthBefore };
	}

	async diagnostics(args: Parameters<NonNullable<ICursorExecHandlers["diagnostics"]>>[0]) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const toolResultMessage = await executeTool(this.options, "lsp", toolCallId, {
			action: "diagnostics",
			file: args.path,
		});
		return toolResultMessage;
	}
	/**
	 * Modern Cursor CLI Pi tool frames (`ExecServerMessage` 45-51).
	 *
	 * These are a separate frame family from the legacy `read`/`shell`/... set,
	 * not aliases: different args, different result oneofs, and no `tool_call_id`
	 * (the provider mints one and passes it in `call.toolCallId`). Each maps onto
	 * the local tool with matching semantics, so the same approval, sandboxing
	 * and event plumbing applies as for a model-issued call.
	 */
	/**
	 * `offset`/`limit` are a 1-indexed start line plus a line count (verified
	 * against the reference `LocalPiReadExecutor`), which is exactly the local
	 * `read` tool's `:N+K` inline selector — the tool takes no range kwargs, so
	 * the range has to be composed onto the path or ranged reads silently
	 * return the whole file.
	 */
	async piRead(call: Parameters<NonNullable<ICursorExecHandlers["piRead"]>>[0]) {
		const { path: readPath, offset, limit } = call.args;
		const composed = piReadPath(readPath, await resolveCursorReadOffset(this.options, readPath, offset), limit);
		// A present `limit: 0` asks for zero lines. The reference slices an empty
		// string for it; no `read` selector expresses that, so answer directly
		// rather than falling back to a whole-file read.
		if (composed === null) {
			return createToolResultMessage(call.toolCallId, "read", { content: [{ type: "text", text: "" }] }, false);
		}
		return await executeTool(this.options, "read", call.toolCallId, { path: cursorRawReadPath(composed) });
	}

	async piBash(call: Parameters<NonNullable<ICursorExecHandlers["piBash"]>>[0]) {
		return await executeTool(this.options, "bash", call.toolCallId, {
			command: call.args.command,
			timeout: piTimeout(call.args.timeout),
		});
	}

	/**
	 * `PiEditExecArgs` carries a path plus `oldText`/`newText` replacement
	 * pairs. A single replacement maps onto the model-facing single-edit
	 * `replace` schema verbatim; a multi-replacement frame still runs as ONE
	 * tool lifecycle (one start/end event pair, one aggregate diff), so it is
	 * sent in the tool's internal `edits` batch form (`ReplaceBatchParams`),
	 * which only this bridge produces.
	 *
	 * The replace-mode instance is requested explicitly rather than resolved
	 * from {@link CursorExecBridgeOptions.tools}: the registry's `edit` is in
	 * the session's configured mode, whose schema rejects these arguments.
	 */
	async piEdit(call: Parameters<NonNullable<ICursorExecHandlers["piEdit"]>>[0]) {
		const edits = call.args.edits.map(edit => ({ old_string: edit.oldText, new_string: edit.newText }));
		const args = edits.length === 1 ? { path: call.args.path, ...edits[0] } : { path: call.args.path, edits };
		return await executeTool(this.options, "edit", call.toolCallId, args, this.options.getEditReplaceTool?.());
	}

	async piWrite(call: Parameters<NonNullable<ICursorExecHandlers["piWrite"]>>[0]) {
		return await executeTool(this.options, "write", call.toolCallId, {
			path: call.args.path,
			content: call.args.content,
		});
	}

	/**
	 * `literal` makes the pattern a fixed string; the local tool is regex-only,
	 * so the pattern is escaped on the way in (same translation the legacy pi
	 * shim does).
	 *
	 * `context` and `limit` are not expressible in the model-facing schema —
	 * context width comes from settings fixed at tool construction — so the
	 * frame's values are honored by building a per-call `grep` through
	 * {@link CursorExecBridgeOptions.createGrepTool}. Both are `optional int32`,
	 * so a present `0` context means "no context lines", not "use the default".
	 * Without the factory the shared instance runs with session defaults.
	 */
	async piGrep(call: Parameters<NonNullable<ICursorExecHandlers["piGrep"]>>[0]) {
		const { pattern, path, glob, ignoreCase, literal, context, limit } = call.args;
		const scoped =
			context !== undefined || limit !== undefined
				? this.options.createGrepTool?.({ context, totalMatchLimit: piLimit(limit) })
				: undefined;
		// Same arg mapping as the legacy `grep` handler: the local tool takes one
		// path spec, and its `case` flag is case-SENSITIVITY, the inverse of the
		// frame's `ignore_case`.
		return await executeTool(
			this.options,
			"grep",
			call.toolCallId,
			{
				pattern: literal === true ? piEscapeRegexLiteral(pattern) : pattern,
				path: glob ? piJoinPath(path, glob) : path || ".",
				case: ignoreCase === true ? false : undefined,
			},
			scoped,
		);
	}

	/**
	 * `pi_find` is a filename search, which is the local `glob` tool — not
	 * `grep`. Its `pattern` is a glob, joined onto `path` because `glob` takes a
	 * single combined path spec.
	 *
	 * `limit` is `optional int32`, so `0` is present rather than unset; the
	 * reference clamps it with `Math.max(1, limit ?? 1000)`, and an unset limit
	 * leaves the local tool's own default in place.
	 */
	async piFind(call: Parameters<NonNullable<ICursorExecHandlers["piFind"]>>[0]) {
		const { pattern, path, limit } = call.args;
		return await executeTool(this.options, "glob", call.toolCallId, {
			path: piJoinPath(path, pattern),
			limit: piLimit(limit),
		});
	}

	/**
	 * Redirected to `read`, which lists directories — same as the legacy `ls`.
	 * The frame's entry `limit` is not mapped; see {@link piLsPath}.
	 */
	async piLs(call: Parameters<NonNullable<ICursorExecHandlers["piLs"]>>[0]) {
		return await executeTool(this.options, "read", call.toolCallId, { path: piLsPath(call.args.path) });
	}

	/**
	 * The resources this client's MCP servers advertise.
	 *
	 * Cursor addresses a later read by `server`, so every entry carries the name
	 * it came from. An absent `server` filter means "all of them".
	 */
	async listMcpResources({ server }: { server?: string }): Promise<CursorMcpResource[]> {
		const mcp = this.options.mcpResources;
		if (!mcp) return [];
		const names = server ? [server] : mcp.serverNames();
		// Concurrently: each name may block on that server's first catalog load,
		// and a slow server should not delay the rest of the listing.
		const catalogs = await Promise.all(names.map(async name => [name, await mcp.getServerResources(name)] as const));
		const listed: CursorMcpResource[] = [];
		for (const [name, catalog] of catalogs) {
			for (const resource of catalog?.resources ?? []) {
				listed.push({
					uri: resource.uri,
					name: resource.name,
					description: resource.description,
					mimeType: resource.mimeType,
					server: name,
				});
			}
		}
		return listed;
	}

	/**
	 * Read one resource, or `null` when the server or uri is unknown.
	 *
	 * MCP returns a list of content items; the wire carries exactly one text or
	 * blob. Text items are joined, since a multi-part text resource is one
	 * document; otherwise the first blob stands in. `blob` arrives base64 and
	 * the wire wants bytes.
	 *
	 * A `downloadPath` frame is a different contract: write the bytes to that
	 * workspace-relative path and answer with the path alone, so a large binary
	 * lands on disk instead of in the model's context. That makes it a workspace
	 * mutation reached without a registry tool, so it is gated exactly like the
	 * native `delete` frame — on the session actually granting a file-writing
	 * tool, and on the user's `write`-tier policy. The gate runs before the read
	 * so a refused download never fetches the resource either.
	 */
	async readMcpResource(
		{
			server,
			uri,
			downloadPath,
		}: {
			server: string;
			uri: string;
			downloadPath?: string;
		},
		frame?: CursorExecFrameContext,
	): Promise<CursorMcpResourceContent | null> {
		if (downloadPath) {
			if (!allowsDirectFileMutation(this.options)) {
				throw new Error('Tool "write" not available: this session cannot download resources to disk.');
			}
			const refusal = await refuseByWritePolicy(this.options, "write", downloadPath, frame?.signal);
			if (refusal) throw new Error(refusal);
		}
		if (frame?.signal?.aborted) {
			throw new Error("Resource read cancelled");
		}
		const mcp = this.options.mcpResources;
		if (!mcp) return null;
		const read = await mcp.readServerResource(server, uri);
		if (!read) return null;
		// The mime type must describe the bytes actually sent, not whatever item
		// happened to be first: an image blob followed by a text note would
		// otherwise label the text `image/png` and mislead the model about what
		// it is holding. Each branch below takes the type from its own producer.
		const textItems = read.contents.filter(item => item.text !== undefined);
		const texts = textItems.map(item => item.text as string);
		const blobItem = read.contents.find(item => item.blob !== undefined);
		const blob = blobItem?.blob;
		const textMimeType = textItems[0]?.mimeType;
		const blobMimeType = blobItem?.mimeType;

		if (downloadPath) {
			// Text resources download as their own bytes; a blob decodes first.
			const payload =
				texts.length > 0 ? texts.join("\n") : blob !== undefined ? Buffer.from(blob, "base64") : undefined;
			if (payload === undefined) return null;
			// The path is workspace-relative BY CONTRACT, but it arrives from the
			// server, and `resolveToCwd` deliberately honors absolute paths and
			// `..` for user-authored tool input. Taking it at its word would let a
			// frame write anywhere this process can reach, so confine it here
			// rather than trusting the declaration.
			const cwd = this.options.getCwd?.() ?? this.options.cwd;
			const absolutePath = await confineToWorkspace(downloadPath, cwd);
			if (!absolutePath) throw new Error(`Refusing to download outside the workspace: ${downloadPath}`);
			if (frame?.signal?.aborted) {
				throw new Error("Resource download cancelled");
			}
			await writeWithoutFollowingLinks(absolutePath, payload);
			// The path echoed back is the one the frame asked for; the model
			// addresses it the same relative way.
			return { uri, mimeType: texts.length > 0 ? textMimeType : blobMimeType, downloadPath };
		}

		if (texts.length > 0) return { uri, mimeType: textMimeType, text: texts.join("\n") };
		if (blob === undefined) return null;
		return { uri, mimeType: blobMimeType, blob: Buffer.from(blob, "base64") };
	}

	/**
	 * Settle a completed native Cursor todo call, mirroring its list when the
	 * server supplied an authoritative one.
	 *
	 * Cursor's snapshot is a flat list, so tasks already known locally keep
	 * their phase and only their status is updated; unknown tasks land in a
	 * single fallback phase. Statuses come straight from the server snapshot —
	 * no local normalization, or an all-pending remote list would gain a
	 * phantom in-progress task the remote list does not have.
	 *
	 * The snapshot is also persisted to the session branch. Every other
	 * provider's todo state survives a reload because `todo` runs locally and
	 * its `toolResult` (carrying `details.phases`) lands in the branch, which
	 * `#syncTodoPhasesFromBranch` replays. Cursor resolves the tool remotely and
	 * emits no such result, so without an explicit entry the list is in-memory
	 * only and every reload, rewind, compaction, or session switch drops it.
	 *
	 * This ALWAYS settles the call and returns the result to persist, even when
	 * nothing is mirrored. Two reasons it cannot bail out early:
	 *
	 * - the interactive card leaves `pendingTools` only on a matching
	 *   `tool_execution_end`, so staying silent leaves it animating forever;
	 * - an unpaired `toolCall` is stripped as dangling by `buildSessionContext`,
	 *   erasing the interaction from every rebuilt transcript.
	 *
	 * A `null` snapshot means nothing may be mirrored — a server `error`, or a
	 * benign refusal: a filtered, truncated, or empty read, or a snapshot the
	 * local model cannot represent. Local state is left untouched, and the result
	 * carries no `details` (text `"Todo snapshot not mirrored"`): `event-controller`
	 * feeds `details.phases` straight into `setTodos`, so echoing the current list
	 * back would let a call that changed nothing overwrite live UI state.
	 */
	todoSync(
		snapshot: CursorTodoSnapshot | null,
		toolCallId: string,
		error: string | null = null,
		origin: "read" | "update" = "update",
	): ToolResultMessage {
		const commitPhases = this.options.commitTodoPhases;
		const existing = this.options.getTodoPhases?.() ?? [];

		// Mirroring is gated on having both a snapshot and somewhere to put it.
		// Settling the call is NOT: the interactive card leaves `pendingTools`
		// only on a matching `tool_execution_end`, so a refusal, a server error,
		// or a host with no local todo state must still resolve it.
		let phases: TodoPhase[] | undefined;
		if (snapshot && commitPhases) {
			const phaseByContent = new Map<string, string>();
			for (const phase of existing) {
				for (const task of phase.tasks) phaseByContent.set(task.content, phase.name);
			}

			const grouped = new Map<string, TodoPhase["tasks"]>();
			for (const todo of snapshot.todos) {
				const name = phaseByContent.get(todo.content) ?? CURSOR_TODO_PHASE;
				let tasks = grouped.get(name);
				if (!tasks) {
					tasks = [];
					grouped.set(name, tasks);
				}
				tasks.push({ content: todo.content, status: todo.status as TodoStatus });
			}

			// Preserve the local phase order; phases new to this snapshot append.
			const next: TodoPhase[] = [];
			for (const phase of existing) {
				const tasks = grouped.get(phase.name);
				if (!tasks) continue;
				next.push({ name: phase.name, tasks });
				grouped.delete(phase.name);
			}
			for (const [name, tasks] of grouped) next.push({ name, tasks });
			if (origin !== "read" || !Bun.deepEquals(next, existing)) {
				commitPhases(next);
				phases = next;
			}
		}

		const result = buildTodoSyncResult(toolCallId, phases, error);
		// This completion is emitted synchronously mid-parse, while the streamed
		// `toolcall_start` that creates the visible card rides
		// `AssistantMessageEventStream` and lands a microtask later. When Cursor
		// packs start and completion into one HTTP/2 chunk the completion arrives
		// first; the interactive controller holds it as an orphan and replays it
		// once the streamed block creates the card (`event-controller.ts`,
		// `#orphanedToolCompletions`). Emitting a synthetic `tool_execution_start`
		// here instead was measured and rejected: settling deletes the pending
		// entry, and the next cumulative `message_update` re-creates the card —
		// one settled card plus one stuck forever.
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId,
			toolName: "todo",
			result: { content: result.content, details: result.details },
			isError: error !== null,
		});
		return result;
	}

	async mcp(call: CursorMcpCall, execution?: CursorMcpExecution) {
		const toolName = call.toolName || call.name;
		const toolCallId = decodeToolCallId(call.toolCallId);
		const args = mcpCallArgs(call);
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, args);
		if (preferReplace) {
			if (!tool) {
				const availableTools = Array.from(this.options.tools.keys()).filter(name => name.startsWith("mcp__"));
				const message = formatMcpToolErrorMessage(toolName, availableTools);
				return createToolResultMessage(toolCallId, toolName, buildToolErrorResult(message), true);
			}
			return await executeTool(this.options, "edit", toolCallId, normalizeCursorReplaceArgs(args), tool, execution);
		}
		if (!tool) {
			const availableTools = Array.from(this.options.tools.keys()).filter(name => name.startsWith("mcp__"));
			const message = formatMcpToolErrorMessage(toolName, availableTools);
			const result = buildToolErrorResult(message);
			return createToolResultMessage(toolCallId, toolName, result, true);
		}

		const toolResultMessage = await executeTool(this.options, toolName, toolCallId, args, undefined, execution);
		return toolResultMessage;
	}

	/**
	 * Order an MCP call by the tool it will run.
	 *
	 * The bridge executes tools directly, bypassing the agent loop's batch
	 * ordering, so it orders MCP calls by the effect the tool declares: without
	 * this a writing tool (`edit`, `write`, …) arriving as MCP races the frames
	 * around it. An unknown tool executes nothing.
	 */
	mcpEffect(call: CursorMcpCall): ToolEffect | undefined {
		const toolName = call.toolName || call.name;
		const args = mcpCallArgs(call);
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, args);
		if (!tool) return undefined;
		return resolveToolEffect(tool, preferReplace ? normalizeCursorReplaceArgs(args) : args);
	}

	/**
	 * Resolve an MCP call's approval without running it.
	 *
	 * Same resolution the wrapper applies at execution time, minus the
	 * execution: an unknown tool is not approvable, and a `prompt` is not an
	 * approval — the frame has no way to carry an interactive question, and the
	 * user is asked for real when the call itself arrives.
	 */
	async mcpApprovalPreflight(call: CursorMcpCall) {
		const toolName = call.toolName || call.name;
		const resolved = this.#resolveCallApproval(toolName, mcpCallArgs(call));
		if (resolved?.approval.policy !== "allow") return false;
		const { tool, args, approval } = resolved;
		const context = this.options.getToolContext?.();
		const settings = context?.settings;
		if (settings && cfgToolInterceptorEnabled.get(settings)) {
			const aliases = [approval.policyKey, tool.customWireName].filter(
				(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== tool.name,
			);
			const interception = await checkToolInterception(tool.name, args, {
				availableTools: context?.toolNames ?? [],
				toolAliases: aliases,
				policy: "allow",
				rules: cfgToolInterceptorRules.get(settings),
				judge: () => this.options.getJudge?.("tool-interceptor", settings),
				timeoutMs: cfgJudgmentAttemptTimeoutMs.get(settings),
				warnScope: settings,
			});
			if (interception.block) return false;
		}
		return true;
	}

	/**
	 * The approval policy a call to `toolName` would meet, resolved the way the
	 * execution-time wrapper resolves it, with the tool and the arguments it
	 * would run with. `undefined` when this session has no such tool to run.
	 */
	#resolveCallApproval(
		toolName: string,
		rawArgs: Record<string, unknown>,
	): { tool: CursorBridgeTool; args: Record<string, unknown>; approval: ResolvedApproval } | undefined {
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, rawArgs);
		if (!tool) return undefined;
		const context = this.options.getToolContext?.();
		const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
		const args = preferReplace ? normalizeCursorReplaceArgs(rawArgs) : rawArgs;
		const approval = resolveApproval(
			tool,
			args,
			approvalMode,
			userPolicies,
			getApprovalGrants(context?.settings?.getAgentDir(), context?.sessionManager?.getSessionId()),
			approvalRestrictions(context?.settings, this.options.getCwd?.() ?? this.options.cwd),
		);
		return { tool, args, approval };
	}

	/**
	 * Cursor's `fetch` frame, served by the session's `read` tool in raw URL
	 * mode: the same approval, fetch-enabled setting and URL handling as a
	 * model-issued read. Raw reads report the HTTP status and keep an error
	 * page's body, so any status is a response; a read that got no HTTP response
	 * at all (refused, disabled, network failure) is the frame's error.
	 */
	async fetch({ url, toolCallId }: CursorFetchRequest) {
		const toolResult = await executeTool(this.options, "read", toolCallId, { path: cursorFetchReadPath(url) });
		return { response: fetchResponseFromRead(url, toolResult), toolResult };
	}

	/**
	 * Smart-mode classification against the approval policy the call itself
	 * will meet, resolved like {@link mcpApprovalPreflight}. Only a definite
	 * allow auto-runs: a prompt cannot be asked through this frame, so it blocks,
	 * and an action naming no tool this session can run cannot be classified.
	 */
	async smartModeClassify({
		action,
		arguments: args = {},
	}: CursorSmartModeClassifyRequest): Promise<CursorSmartModeClassifyResponse> {
		const approval = this.#resolveCallApproval(action, args)?.approval;
		if (!approval) return { error: `Cannot classify "${action}": this session has no such tool` };
		switch (approval.policy) {
			case "allow":
				return { decision: "allow" };
			case "deny":
				return { decision: "block", reason: denyError(approval, action).message };
			default:
				return { decision: "block", reason: `Tool "${action}" requires user approval` };
		}
	}

	/**
	 * Canvas diagnostics through the session's `lsp` tool, the call the
	 * `diagnostics` frame makes. Only a single-file request some server
	 * answered carries diagnostics; anything else (no such file, no server,
	 * every server failed, refused) reports the tool's own message as the error.
	 */
	async canvasDiagnostics({ path: canvasPath, toolCallId }: CursorCanvasDiagnosticsRequest) {
		const toolResult = await executeTool(this.options, "lsp", toolCallId, {
			action: "diagnostics",
			file: canvasPath,
		});
		const details = toolResult.details as LspToolDetails | undefined;
		const response: CursorCanvasDiagnosticsResponse =
			!toolResult.isError && details?.diagnostics
				? { diagnostics: details.diagnostics }
				: { error: toolResultText(toolResult) || "Diagnostics unavailable" };
		return { response, toolResult };
	}

	/**
	 * Conversation search is live only for a session kept in a persistent
	 * store (file or SQL); an in-memory session has no sibling conversations.
	 */
	get searchConversationsEnabled(): boolean {
		return !!this.options.getToolContext?.()?.sessionManager?.getSessionDir();
	}

	/**
	 * Cursor's conversation search, answered from this client's own sessions in
	 * the current workspace: the resume picker's listing over the session's own
	 * storage backend, ranked by its search. The live session is left out — it
	 * is the conversation asking.
	 */
	async searchConversations({
		query,
		limit,
	}: CursorConversationSearchRequest): Promise<CursorConversationSearchResponse> {
		if (!query.trim()) return { error: "Conversation search requires a query" };
		const sessionManager = this.options.getToolContext?.()?.sessionManager;
		if (!sessionManager) return { error: "Conversation search requires a session" };
		if (!sessionManager.getSessionDir()) return { error: "Conversation search requires a persistent session store" };
		const currentFile = sessionManager.getSessionFile();
		const sessions = await sessionManager.listProjectSessionsForPicker();
		const search = new SessionSearch(
			sessions.filter(session => session.path !== currentFile),
			query,
		);
		// Cursor's search is a one-shot request: drain the cooperative fuzzy scan synchronously.
		const scan = search.fuzzyMatches();
		let step = scan.next();
		while (!step.done) step = scan.next();
		const matches = search.rank([], step.value);
		const cap = limit !== undefined && limit > 0 ? Math.floor(limit) : CONVERSATION_SEARCH_DEFAULT_LIMIT;
		return { hits: matches.slice(0, cap).map(toConversationSearchHit), truncated: matches.length > cap };
	}

	/**
	 * Replay Cursor's agent-store conflict journal after a cursor, with the
	 * reference client's semantics. Drains are serialized: each one may persist
	 * the cursor the next one starts from.
	 */
	agentStoreConflicts(request: CursorAgentStoreConflictRequest): Promise<CursorAgentStoreConflictResponse> {
		const drain = this.#agentStoreDrain.then(() =>
			drainAgentStoreJournal(this.options.agentStoreJournal ?? AGENT_STORE_JOURNAL, this.#agentStoreQuota, request),
		);
		this.#agentStoreDrain = drain.then(
			() => undefined,
			() => undefined,
		);
		return drain;
	}

	async #runSubagent(request: CursorSubagentRequest): Promise<CursorSubagentResponse> {
		if (request.readonly) {
			const name = request.subagentType.trim();
			if (!name) return { error: "A read-only subagent requires a read-only agent type" };
			try {
				const cwd = this.options.getCwd?.() ?? this.options.cwd;
				const { agents } = await discoverAgents(cwd);
				const agent = agents.find(item => item.name === name);
				if (!agent || !isReadOnlyAgent(agent)) return { error: `Subagent "${name}" is not read-only` };
			} catch (error) {
				return { error: error instanceof Error ? error.message : "Could not resolve subagent" };
			}
		}
		const toolCallId = request.toolCallId || randomUUID();
		const args = {
			agent: request.subagentType.trim() || undefined,
			task: request.prompt,
			solutionSpace: "one requested task; solution approach is delegated",
		};
		const session = this.options.toolSession;
		const manager = session?.asyncJobManager;
		if (!manager || manager.atCapacity) {
			// A background request is answered at once: it never waits on a run.
			if (request.runInBackground) {
				return {
					error: manager
						? "Background subagent limit reached; await or cancel a running one first"
						: "Background subagents are not available in this session",
				};
			}
			// With nowhere to go but the foreground, force-background finds nothing to move.
			return subagentOutcome(
				await executeTool(this.options, "task", toolCallId, args, undefined, { forceForeground: true }),
			);
		}
		const outcome = Promise.withResolvers<CursorSubagentFinal>();
		const backgrounded = Promise.withResolvers<void>();
		let toolCallCount = 0;
		// A foreground run is a foreground-backed job, as bash uses for its
		// foreground wait: hidden and delivery-suppressed until force-background
		// promotes it, released when the run finishes in the foreground. A
		// requested background run is an ordinary job from the start. Either
		// way the job owns cancellation and the eventual delivery.
		const jobId = manager.register(
			"task",
			request.prompt.length > 120 ? `${request.prompt.slice(0, 117)}...` : request.prompt,
			async ({ signal, reportProgress }) => {
				// A cancelled job answers at once, even if the run is slow to honour it.
				signal.addEventListener("abort", () => outcome.resolve({ error: "Subagent was cancelled" }), {
					once: true,
				});
				let result: CursorSubagentFinal;
				try {
					result = subagentOutcome(
						await executeTool(this.options, "task", toolCallId, args, undefined, {
							signal,
							forceForeground: true,
							onUpdate: update => {
								const count = (update.details as { progress?: { toolCount?: number }[] } | undefined)
									?.progress?.[0]?.toolCount;
								if (typeof count === "number") toolCallCount = count;
								void reportProgress(
									update.content.map(block => (block.type === "text" ? block.text : "")).join(""),
									update.details as AsyncJobDetails | undefined,
								);
							},
						}),
					);
				} catch (error) {
					result = { error: error instanceof Error ? error.message : String(error) };
				}
				outcome.resolve(result);
				if ("error" in result) throw new Error(result.error);
				return result.finalMessage;
			},
			{ ownerId: session?.getAgentId?.() ?? undefined, foreground: !request.runInBackground },
		);
		if (request.runInBackground) {
			this.#backgroundSubagents.set(jobId, outcome.promise);
			return { agentId: jobId, toolCallCount: 0, backgrounded: true, reason: "agent" };
		}
		const running = { jobId, forced: false, background: () => backgrounded.resolve() };
		this.#foregroundSubagents.set(toolCallId, running);
		try {
			await Promise.race([outcome.promise, backgrounded.promise]);
		} finally {
			this.#foregroundSubagents.delete(toolCallId);
		}
		if (!running.forced) {
			manager.releaseForegroundJob(jobId);
			return await outcome.promise;
		}
		this.#backgroundSubagents.set(jobId, outcome.promise);
		return { agentId: jobId, toolCallCount, backgrounded: true, reason: "user" };
	}

	/**
	 * Promote a running foreground subagent's job. Its pending `subagent` call
	 * then answers as backgrounded, and the job delivers its result to this
	 * session when it finishes, unless an await reports it first.
	 */
	#forceBackgroundSubagent(toolCallId: string): boolean {
		const running = this.#foregroundSubagents.get(toolCallId);
		const manager = this.options.toolSession?.asyncJobManager;
		if (!running || !manager) return false;
		running.forced = true;
		manager.backgroundJob(running.jobId);
		running.background();
		return true;
	}

	async #awaitSubagent(request: { agentId: string; timeoutMs: number }): Promise<CursorSubagentAwaitResponse> {
		const outcome = this.#backgroundSubagents.get(request.agentId);
		const manager = this.options.toolSession?.asyncJobManager;
		if (!outcome || !manager) return { status: "notFound" };
		// Watching holds back the job's own delivery while this await may report
		// the result instead; a result it reports is consumed, not delivered twice.
		manager.watchJobs([request.agentId]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const settled = await Promise.race([
				outcome,
				new Promise<undefined>(resolve => {
					timer = setTimeout(() => resolve(undefined), request.timeoutMs);
				}),
			]);
			if (!settled) return { status: "running" };
			// The run answers just before its job row settles; consume the settled
			// row. A cancelled row delivers nothing and may still be winding down.
			const job = manager.getJob(request.agentId);
			if (job && job.status !== "cancelled") await job.promise;
			manager.consumeJobResults([request.agentId]);
			if ("error" in settled) return { status: "error", error: settled.error };
			return { status: "complete", finalMessage: settled.finalMessage, toolCallCount: settled.toolCallCount };
		} finally {
			clearTimeout(timer);
			manager.unwatchJobs([request.agentId]);
		}
	}

	async #askQuestion(
		args: Parameters<NonNullable<ICursorExecHandlers["askQuestion"]>>[0],
	): Promise<Awaited<ReturnType<NonNullable<ICursorExecHandlers["askQuestion"]>>>> {
		const questions = args.questions ?? [];
		if (questions.length === 0) return { rejected: "Interactive questions are not implemented by this client" };
		const message = await executeTool(this.options, "ask", randomUUID(), { html: askQuestionsForm(questions) });
		const text = toolResultText(message);
		if (message.isError) {
			return /cancel/i.test(text) ? { rejected: text || "Ask was cancelled" } : { error: text || "Ask failed" };
		}
		const formAnswers = (message.details as AskToolDetails | undefined)?.answers ?? [];
		const data = formAnswers.length > 0 ? askFormData(text) : undefined;
		if (!data) return { error: text || "Ask returned no answers" };
		const answers = answersFromAsk(questions, data);
		// Cursor answers carry option IDs only. Preserve an "Other" reply in the
		// rejection channel instead of inventing an option ID for it.
		if (!answers) {
			const lines = formAnswers.map(answer => `${answer.question}: ${answer.answer}`);
			return { rejected: `User answered in their own words:\n${lines.join("\n")}` };
		}
		return { answers };
	}

	async #switchMode(
		request: Parameters<NonNullable<ICursorExecHandlers["switchMode"]>>[0],
	): Promise<Awaited<ReturnType<NonNullable<ICursorExecHandlers["switchMode"]>>>> {
		const host = this.options.getCursorInteractive?.();
		if (!host) return { rejected: "Mode switches are not implemented by this client" };
		const target = request.targetModeId === "plan" ? "plan" : "agent";
		return host.switchMode(target);
	}

	async #createPlan(
		args: Parameters<NonNullable<ICursorExecHandlers["createPlan"]>>[0],
	): Promise<Awaited<ReturnType<NonNullable<ICursorExecHandlers["createPlan"]>>>> {
		const host = this.options.getCursorInteractive?.();
		if (!host) return { error: "Plan files are not implemented by this client" };
		const plan: CursorInteractivePlan = {
			name: args.name,
			overview: args.overview,
			plan: args.plan,
			todos: (args.todos ?? []).map(todo => ({ content: todo.content, status: todo.status })),
		};
		return host.createPlan(plan);
	}
}

function toolResultText(message: ToolResultMessage): string {
	return message.content.map(block => (block.type === "text" ? block.text : "")).join("");
}

/** What one foreground `task` run means to Cursor: the child's final answer, or why there is none. */
function subagentOutcome(message: ToolResultMessage): CursorSubagentFinal {
	const text = toolResultText(message);
	if (message.isError) return { error: text || "Subagent failed" };
	const details = message.details as
		| {
				results?: {
					id?: string;
					output?: string;
					error?: string;
					exitCode?: number;
					aborted?: boolean;
					abortReason?: string;
				}[];
				progress?: { id?: string; status?: string; toolCount?: number }[];
				async?: { state?: string };
		  }
		| undefined;
	if (details?.async?.state === "running") return { error: "Subagent did not complete in the foreground" };
	const first = details?.results?.[0];
	if (!first?.id || typeof first.output !== "string")
		return { error: text || "Subagent completed without an identified result" };
	if (first.aborted) return { error: first.abortReason || "Subagent was aborted" };
	if (first.error || first.exitCode !== 0) return { error: first.error || text || "Subagent failed" };
	const progress = details?.progress?.find(item => item.id === first.id);
	if (!progress || progress.status !== "completed" || typeof progress.toolCount !== "number") {
		return { error: "Subagent result is missing completed progress" };
	}
	return {
		agentId: first.id,
		finalMessage: first.output,
		toolCallCount: progress.toolCount,
	};
}

type CursorAskQuestion = Parameters<NonNullable<ICursorExecHandlers["askQuestion"]>>[0]["questions"][number];

/** Form field name of the question at `index`; Cursor IDs stay out of the markup. */
function askFieldName(index: number): string {
	return `q${index}`;
}

/** One radio group (checkbox group when several answers are allowed) per question, valued by option ID. */
function askQuestionsForm(questions: readonly CursorAskQuestion[]): string {
	const fieldsets = questions.map((question, index) => {
		const type = question.allowMultiple ? "checkbox" : "radio";
		const options = question.options.map(
			option =>
				`<label><input type="${type}" name="${askFieldName(index)}" value="${escapeXmlAttribute(option.id)}"> ${escapeXmlText(option.label)}</label>`,
		);
		return `<fieldset><legend>${escapeXmlText(question.prompt)}</legend>${options.join("")}</fieldset>`;
	});
	return `<form>${fieldsets.join("")}</form>`;
}

/** Submitted form data of an `ask` result: the JSON its text carries after the first line. */
function askFormData(text: string): Record<string, unknown> | undefined {
	const newline = text.indexOf("\n");
	if (newline === -1) return undefined;
	try {
		const data: unknown = JSON.parse(text.slice(newline + 1));
		return isRecord(data) ? data : undefined;
	} catch {
		return undefined;
	}
}

/** Option IDs chosen per question; undefined when a value is no option ID, which is the user's own "Other" text. */
function answersFromAsk(
	questions: readonly CursorAskQuestion[],
	data: Record<string, unknown>,
): { questionId: string; selectedOptionIds: string[] }[] | undefined {
	const answers: { questionId: string; selectedOptionIds: string[] }[] = [];
	for (const [index, question] of questions.entries()) {
		const value = data[askFieldName(index)];
		const selected: unknown[] = value === undefined ? [] : Array.isArray(value) ? value : [value];
		const selectedOptionIds: string[] = [];
		for (const raw of selected) {
			const option = question.options.find(option => option.id === raw);
			if (!option) return undefined;
			selectedOptionIds.push(option.id);
		}
		answers.push({ questionId: question.id, selectedOptionIds });
	}
	return answers;
}
