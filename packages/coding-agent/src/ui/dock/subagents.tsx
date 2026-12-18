/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The pinned subagents HUD (`subagents` slot, text terminals only; a Tern
 * host shows running agents in the HUD pills or the tray).
 *
 * A blank row, a bold accent `Subagents · 2 running` header (the agent-hub
 * key right-aligned when it fits), then one tree row per running subagent —
 * `⟳ [model] Id ⟨type⟩: description` (or a muted preview of its assignment;
 * the `⟳` muted while the agent only waits on its own agents or jobs) —
 * at most three while collapsed, with a `… n more — expand` / `… show less`
 * row. With the live preview (`display.subagentLivePreview`) a row that has
 * called a tool carries a second row with that call: the one running, else
 * the one being written, else the last one marked with how it ended; an
 * elapsed marker joins a call that ran over five seconds. Registry facts add a
 * Supervisor job's name, backend state and machine, the observed session title,
 * and the run time (whole minutes while live).
 *
 * A click on an agent's rows focuses that agent (`onFocus`); one on the
 * expander toggles the list (`onToggle`). Terminal look:
 * `src/ui/styles/dock/subagents.ts`.
 */
import { type JSXNode, signal } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { toolIntentLabel } from "@oh-my-pi/pi-wire";
import { sanitizeDisplayLabel } from "../../extensibility/inventory/display-text";
import {
	type AgentRuntime,
	agentDisplayState,
	agentPresentation,
	agentRuntime,
	progressMetrics,
} from "../../modes/view-model/overlays/agent-hub-projection";
import type { AgentRecordLike } from "../../registry/agent-hub-types";
import type { ObservableSession } from "../../task/session-observer-registry";
import { formatTaskId, isWaitingOnOwnWork, labelEchoesHandle } from "../../task/task-details";
import { supervisorAgentName } from "../../tools/agent-name";
import { HomeTextMemo, shortenEmbeddedPaths, shortenToolArgumentPaths } from "../../utils/render-utils";
import "../styles/dock";

/** The tool call a live-preview row shows. */
export interface SubagentCall {
	readonly tool: string;
	/** The call's intent, else its arguments, on one line. */
	readonly detail?: string;
	/** Running, or still being written; false for the last finished call. */
	readonly live: boolean;
	/** A finished call that failed. */
	readonly error?: boolean;
	/** Epoch ms a running call started (its elapsed marker). */
	readonly startedAt?: number;
}

/** One running subagent as the HUD lists it. */
export interface SubagentEntry {
	/** Registry id (the click target). */
	readonly id: string;
	/** A Supervisor job's sanitized name, shown in place of its random job id. */
	readonly name?: string;
	/** A Supervisor job: no agent-type badge. */
	readonly supervisor?: boolean;
	/** Agent type; a badge unless it is the generic `task`. */
	readonly agent?: string;
	/** A Supervisor job's backend state when it is not plainly executing (`completed · draining`). */
	readonly state?: string;
	/** Actual run time: whole minutes while live (`<1m`, `3m`), the exact span once settled. */
	readonly runtime?: string;
	/** Observed session title (native session or Supervisor worker), when it says more than the name. */
	readonly title?: string;
	/** The machine a Supervisor job runs on. */
	readonly host?: string;
	/** The spawn description, when it says more than the id. */
	readonly description?: string;
	/** Without a description: the assignment's opening, muted. */
	readonly preview?: string;
	/** The resolved model (`display.feedModelBadge`), its thinking level and advisor. */
	readonly model?: {
		readonly identity: string;
		readonly thinking?: string;
		readonly advisor?: boolean;
	};
	readonly call?: SubagentCall;
	/** It runs, but only waits on its own agents or jobs ({@link isWaitingOnOwnWork}). */
	readonly waiting?: boolean;
}

/** What the HUD shows; the controller feeds it from the observer registry. */
export class SubagentHudModel {
	readonly entries = signal<readonly SubagentEntry[]>([]);
	/** Every agent listed, with a `… show less` row. */
	readonly expanded = signal(false);
	readonly livePreview = signal(false);
	/** The agent hub's key, shown right of the header. */
	readonly hubKey = signal<string | undefined>(undefined);
	/** A click on an agent's rows. */
	onFocus: ((id: string) => void) | undefined;
	/** A click on the expander row. */
	onToggle: (() => void) | undefined;
}

/** Item rows a collapsed list shows before the expander. */
export const SUBAGENT_HUD_COLLAPSED = 3;

/** How many agents to list and which expander row follows. */
export function subagentLayout(
	running: number,
	expanded: boolean,
): {
	readonly items: number;
	readonly toggle: "expand" | "collapse" | undefined;
} {
	if (running <= SUBAGENT_HUD_COLLAPSED) return { items: running, toggle: undefined };
	return expanded ? { items: running, toggle: "collapse" } : { items: SUBAGENT_HUD_COLLAPSED, toggle: "expand" };
}

/** An untrusted label on one row: newlines marked, then escapes and controls removed. */
function oneLine(text: string): string {
	return sanitizeDisplayLabel(text.replace(/\s*[\r\n]+\s*/g, " ↵ "));
}

const MINUTE_MS = 60_000;

/**
 * Registry facts a HUD row reads beside its observer session: the current run's
 * lifecycle, the session that corroborates a native run, and the observed title.
 */
export type HudAgentRecord = Pick<
	AgentRecordLike,
	"id" | "displayName" | "kind" | "execution" | "lifecycle" | "session" | "sessionTitle" | "peer"
>;

/** Registry lookup for HUD rows; rows without a record use observer data alone. */
export type HudAgentLookup = (id: string) => HudAgentRecord | undefined;

/**
 * Actual run time of a HUD row, from the same shared policy as the Agent Hub: backend
 * execution boundaries for Supervisor jobs, else the observer's current-run frame aged
 * from its arrival, else the registry's current-run start. A job the backend reports
 * finished (result still draining) is frozen.
 */
function hudRuntime(session: ObservableSession, now: number, record?: HudAgentRecord): AgentRuntime | undefined {
	const execution = session.execution ?? record?.execution;
	const kind = execution ? "external" : "sub";
	return agentRuntime(
		{
			status: "running",
			kind,
			execution,
			lifecycle: record?.lifecycle,
			...(record && kind === "sub" ? { session: record.session } : {}),
		},
		session,
		progressMetrics(session),
		now,
	);
}

/** Observed session title of a HUD row, sanitized like every other agent view; never its id or name. */
function hudSessionTitle(session: ObservableSession, record: HudAgentRecord | undefined): string | undefined {
	const execution = session.execution ?? record?.execution;
	return agentPresentation({
		id: session.id,
		displayName: record?.displayName ?? session.agent ?? session.id,
		kind: execution ? "external" : "sub",
		sessionTitle: record?.sessionTitle,
		peer: record?.peer,
		execution,
	}).title;
}

/** Elapsed minutes for the compact HUD; settled spans keep their exact value. */
function formatHudRuntime(runtime: AgentRuntime): string {
	if (runtime.ms < MINUTE_MS) return runtime.live ? "<1m" : formatDuration(runtime.ms);
	return formatDuration(runtime.live ? Math.floor(runtime.ms / MINUTE_MS) * MINUTE_MS : runtime.ms);
}

function isHudSubagent(session: ObservableSession): boolean {
	return session.kind === "subagent" && session.status === "active";
}

/** Delay until a listed live runtime crosses its next whole minute; undefined when none is live. */
export function nextSubagentElapsedTickMs(
	sessions: readonly ObservableSession[],
	now: number,
	records?: HudAgentLookup,
): number | undefined {
	let delay: number | undefined;
	for (const session of sessions) {
		if (!isHudSubagent(session)) continue;
		const runtime = hudRuntime(session, now, records?.(session.id));
		if (!runtime?.live) continue;
		const next = MINUTE_MS - (runtime.ms % MINUTE_MS);
		delay = delay === undefined ? next : Math.min(delay, next);
	}
	return delay;
}

/** A call's intent as its preview row words it; the HUD redraws every listed agent per observer change. */
const intentDetails = new HomeTextMemo(intent => shortenEmbeddedPaths(sanitizeDisplayLabel(toolIntentLabel(intent))));
/** A call's arguments as its preview row words them, by argument key. */
const argsDetails = new Map<string | undefined, HomeTextMemo>();

/** The preview row's words for a call's arguments. */
function argsDetail(args: string, argsKey: string | undefined): string {
	let memo = argsDetails.get(argsKey);
	if (!memo) {
		memo = new HomeTextMemo(source => shortenToolArgumentPaths(replaceTabs(source), argsKey));
		argsDetails.set(argsKey, memo);
	}
	return memo.get(args);
}

/** An assignment's muted preview, for an agent without a description. */
const assignmentPreviews = new HomeTextMemo(assignment => shortenEmbeddedPaths(oneLine(assignment)));

/** The call a running agent's preview row shows, from its progress. */
function previewCall(session: ObservableSession): SubagentCall | undefined {
	const progress = session.progress;
	if (progress?.status !== "running") return undefined;
	const running = progress.currentTool;
	const writing = !running && progress.streaming?.kind === "call" ? progress.streaming : undefined;
	const recent = progress.recentTools[0];
	const call = running
		? {
				tool: running,
				intent: progress.currentToolIntent,
				args: progress.currentToolArgs,
				argsKey: progress.currentToolArgsKey,
			}
		: (writing ?? recent);
	if (!call) return undefined;
	const detail = call.intent
		? intentDetails.get(call.intent)
		: call.args
			? argsDetail(call.args, call.argsKey)
			: undefined;
	const live = running !== undefined || writing !== undefined;
	return {
		tool: replaceTabs(call.tool),
		...(detail ? { detail } : {}),
		live,
		...(!live && recent?.isError ? { error: true } : {}),
		...(running && progress.currentToolStartMs ? { startedAt: progress.currentToolStartMs } : {}),
	};
}

/**
 * The HUD's entries: every active subagent in registry order (detached spawns and sync calls alike).
 * `records` adds registry facts (run lifecycle, observed title); `now` dates live run times.
 */
export function subagentEntries(
	sessions: readonly ObservableSession[],
	modelBadge = false,
	records?: HudAgentLookup,
	now = Date.now(),
): SubagentEntry[] {
	const out: SubagentEntry[] = [];
	for (const session of sessions) {
		if (!isHudSubagent(session)) continue;
		const progress = session.progress;
		const record = records?.(session.id);
		const execution = session.execution;
		const description = session.description?.trim() || progress?.description?.trim();
		// The jump list names a Supervisor job instead of its random job id; clicks still
		// route by `session.id`, and the Hub inspector shows the stable address.
		const displayId = execution
			? sanitizeDisplayLabel(execution.name || supervisorAgentName({ task: description || progress?.task || "" }))
			: formatTaskId(session.id);
		const distinct =
			description && !labelEchoesHandle(session.id, description) && !labelEchoesHandle(displayId, description)
				? oneLine(description)
				: undefined;
		// No spawn description: a preview of the raw assignment, never the rendered prompt.
		const assignment = distinct ? undefined : (progress?.assignment ?? progress?.task)?.trim();
		const preview =
			assignment && !labelEchoesHandle(session.id, assignment) ? assignmentPreviews.get(assignment) : undefined;
		const identity = progress?.resolvedModelIdentity ?? progress?.resolvedModel ?? execution?.model;
		const agent = session.agent ?? progress?.agent;
		const call = previewCall(session);
		const state = execution ? agentDisplayState({ status: "running", kind: "external", execution }) : undefined;
		const runtime = hudRuntime(session, now, record);
		const title = hudSessionTitle(session, record);
		const distinctTitle = title && title !== displayId && title !== description ? title : undefined;
		const host = execution?.machine ? sanitizeDisplayLabel(execution.machine) : undefined;
		out.push({
			id: session.id,
			...(execution ? { name: displayId, supervisor: true } : {}),
			...(agent ? { agent } : {}),
			...(distinct ? { description: distinct } : {}),
			...(preview ? { preview } : {}),
			...(state && !state.executing ? { state: state.label } : {}),
			...(runtime ? { runtime: formatHudRuntime(runtime) } : {}),
			...(distinctTitle ? { title: distinctTitle } : {}),
			...(host ? { host } : {}),
			...(modelBadge && identity
				? {
						model: {
							identity,
							...(progress?.resolvedThinkingLevel ? { thinking: progress.resolvedThinkingLevel } : {}),
							...(progress?.advisor ? { advisor: true } : {}),
						},
					}
				: {}),
			...(call ? { call } : {}),
			...(isWaitingOnOwnWork(progress) ? { waiting: true } : {}),
		});
	}
	return out;
}

/** See the module docs. */
export function SubagentHud(props: { readonly model: SubagentHudModel }): JSXNode {
	const model = props.model;
	return () => {
		if (model.entries().length === 0) return undefined;
		return (
			<col
				role="omp.hud.subagents"
				term={{ subagents: model }}
				onAction={act => {
					if (act === "subagents.toggle") model.onToggle?.();
					else if (act.startsWith("subagents.focus=")) model.onFocus?.(act.slice("subagents.focus=".length));
				}}
			/>
		);
	};
}
