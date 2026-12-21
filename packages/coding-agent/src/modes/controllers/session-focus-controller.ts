import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent } from "@oh-my-pi/pi-ai";
import type { ExternalAgentViewEvent, WorkerView } from "../../registry/agent-hub-types";
import { type AgentLifecycleApi, AgentLifecycleManager } from "../../registry/agent-lifecycle";
import {
	type AgentRef,
	AgentRegistry,
	type AgentRegistryApi,
	MAIN_AGENT_ID,
	type RegistryEvent,
} from "../../registry/agent-registry";
import { type AgentViewSession, isAgentViewSession } from "../../session/agent-session-handle";
import type { AgentSessionEvent } from "../../session/agent-session-events";
import { buildSessionContext, type SessionContext } from "../../session/session-context";
import { parseSessionEntries } from "../../session/session-loader";
import { toolExecutionStartTimes } from "../../session/exit-diagnostics";
import { readTextInflated } from "@oh-my-pi/pi-utils";
import { sameMessageContent, sessionMessagePersistenceKey } from "../../session/turn-persistence";
import { createWorkerView, isAgentInSession } from "../agent-hub-runtime";
import { committedTodoPhases } from "../../tools/todo";
import { setTerminalTitleState } from "../../utils/title-generator";
import type { InteractiveModeContext } from "../types";
import { shiftImageMarkers } from "../view-model/prompt/composer-attachments";

/** Whether a rebuild's own reads of the session already show `event`, the `arrival`-th it emitted. */
type ShownByRebuild = (event: AgentSessionEvent, arrival: number) => boolean;

/**
 * A message's identity candidate in both the rebuilt transcript and live events. An extension
 * message (`custom` or `hookMessage`) is persisted as a custom entry under its own timestamp and
 * rebuilt as a new `custom` object, so it is keyed by type and timestamp; the rest by persistence
 * key, else the object. The key can collide for distinct messages minted in the same millisecond,
 * so {@link replayedIncludes} confirms a hit by content, mirroring the persistence path.
 */
function transcriptKey(message: AgentMessage): unknown {
	if (message.role === "custom" || message.role === "hookMessage")
		return `custom:${message.customType}:${message.timestamp}`;
	return sessionMessagePersistenceKey(message) ?? message;
}

/** Whether the rebuilt transcript (grouped by {@link transcriptKey}) already shows this exact message. */
function replayedIncludes(replayed: ReadonlyMap<unknown, readonly AgentMessage[]>, message: AgentMessage): boolean {
	return replayed.get(transcriptKey(message))?.some(candidate => sameMessageContent(candidate, message)) ?? false;
}

/**
 * Pick the most recently active inspectable worker, including parked/failed history.
 * Advisors retain their read-only live-tail viewer; capabilities govern worker actions.
 * The main session is the view itself, not a focus target. A focused caller passes
 * its id to cycle to the next-most-recent agent (wrapping), so repeated
 * presses walk the roster instead of sticking on the newest row.
 */
export function pickRecentFocusableAgentId(refs: readonly AgentRef[], currentId?: string): string | undefined {
	const ordered = refs
		.filter(ref => ref.id !== MAIN_AGENT_ID && ref.kind !== "advisor")
		.toSorted(
			(a, b) =>
				b.lastActivity - a.lastActivity || b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
		);
	if (ordered.length === 0) return undefined;
	if (!currentId) return ordered[0]?.id;
	const currentIndex = ordered.findIndex(ref => ref.id === currentId);
	if (currentIndex === -1) return ordered[0]?.id;
	return ordered[(currentIndex + 1) % ordered.length]?.id;
}

interface WorkerDraft {
	text: string;
	images?: ImageContent[];
	links?: (string | undefined)[];
}

/** Retarget transcript, composer and navigation without changing backend ownership. */
export class SessionFocusController {
	#focusedAgentId: string | undefined;
	#focusedRef: AgentRef | undefined;
	/** Session currently attached while focused; undefined when unfocused. */
	#attachedSession: AgentViewSession | undefined;
	#worker: WorkerView | undefined;
	#history: { messages: readonly AgentMessage[] } | undefined;
	#focusAttachment: Promise<void> | undefined;
	#registryUnsubscribe: (() => void) | undefined;
	#attachGeneration = 0;
	/** Settles once a newer attachment starts, so a run still held by an older one stops blocking the dispatch chain. */
	#attachSuperseded = Promise.withResolvers<void>();
	/** Monotonic focus-request id: a request that resolves after a newer one drops instead of clobbering the view. */
	#focusRequestSeq = 0;
	#drafts = new Map<string, WorkerDraft>();
	/** Agent last reported through `agent_view_changed`; undefined for the main session. */
	#shownAgentId: string | undefined;
	/**
	 * The transcript shows a snapshot drawn over the main session ({@link #renderSnapshot}), not a
	 * session's own view: main's view is gone, so the next attachment has nothing of it to park.
	 */
	#snapshotShown = false;
	/**
	 * When the focused agent's last run handed its result over, if that run was already over when
	 * the view focused it: only a later handover ends the agent.
	 */
	#handedOverAt: number | undefined;

	constructor(
		private ctx: InteractiveModeContext,
		private registry: AgentRegistryApi = AgentRegistry.global(),
		private lifecycle: () => AgentLifecycleApi = () => AgentLifecycleManager.global(),
	) {}

	get focusedAgentId(): string | undefined {
		return this.#focusedAgentId;
	}

	/** Focused live session, undefined when unfocused. */
	get target(): AgentViewSession | undefined {
		return this.#attachedSession;
	}

	get worker(): WorkerView | undefined {
		return this.#worker;
	}
	/** Inspect a worker without reviving it. Execution is an explicit composer/resume action. */
	async focusAgent(id: string, options?: { refresh?: boolean }): Promise<void> {
		if (this.ctx.collabGuest) throw new Error("Viewing agents is unavailable in a collab session.");
		if (id === MAIN_AGENT_ID) return this.unfocus();
		return this.#focus(id, options);
	}

	/**
	 * Focus agent `id`. `reuseRequest` focuses as that existing focus request instead of minting a
	 * newer one, so a focus the user asked for meanwhile still lands after it.
	 */
	async #focus(id: string, options?: { refresh?: boolean }, reuseRequest?: number): Promise<void> {
		const ref = this.registry.get(id);
		if (!ref) throw new Error(`Agent ${id} is no longer available`);
		if (ref.runsElsewhere) {
			throw new Error(`Agent ${id} runs outside this session: open its transcript in the Agent Hub.`);
		}
		if (ref.kind === "external" && !isAgentInSession(ref, this.ctx.session.sessionManager.getSessionId())) {
			throw new Error("Supervisor child belongs to another session.");
		}
		if (ref.kind === "external" && !ref.external) throw new Error("Supervisor transcript controls are unavailable");
		const request = reuseRequest ?? ++this.#focusRequestSeq;
		if (!options?.refresh && id === this.#focusedAgentId && this.#worker && !this.#focusAttachment) return;
		const handle = ref.session ?? undefined;
		// Main-thread handles are local sessions or mirrors of worker-homed ones, both viewable; only a
		// worker's peer handle (a session homed on another thread, seen from a worker) is not.
		if (handle && !isAgentViewSession(handle)) {
			throw new Error(`Agent ${id} is homed on another thread and can only be viewed from the main thread.`);
		}
		let history: SessionContext | undefined;
		let toolStarts: ReadonlyMap<string, number> | undefined;
		if (!handle && ref.kind !== "external") {
			if (!ref.sessionFile) throw new Error(`Agent ${id} has no transcript`);
			try {
				const entries = parseSessionEntries(await readTextInflated(ref.sessionFile)).filter(
					entry => entry.type !== "session",
				);
				history = buildSessionContext(entries, undefined, undefined, { transcript: true });
				toolStarts = toolExecutionStartTimes(entries);
			} catch (error) {
				if (request !== this.#focusRequestSeq) return;
				throw error;
			}
			if (request !== this.#focusRequestSeq) return;
		}
		const session = handle;
		const sameSession = id === this.#focusedAgentId && session === this.#attachedSession;
		let attachment = this.#focusAttachment;
		if (!sameSession || !attachment) {
			this.#nextAttachGeneration();
			this.#switchDraft(id);
			this.#focusedAgentId = id;
			this.#focusedRef = ref;
			this.#handedOverAt = ref.status === "running" ? undefined : ref.lifecycle?.acceptedAt;
			this.#attachedSession = session;
			const snapshot = { messages: history?.messages ?? session?.messages ?? [] };
			this.#history = snapshot;
			this.#worker = this.#createWorkerView(ref, snapshot);
			this.#registryUnsubscribe ??= this.registry.onChange(e => this.#onRegistryEvent(e));
			if (ref.kind === "external") {
				attachment = this.#attachExternal(ref);
			} else if (session) {
				attachment = this.#attach(session);
			} else {
				this.ctx.unsubscribe?.();
				this.ctx.unsubscribe = undefined;
				this.#renderSnapshot(history!.messages, toolStarts, true);
				this.ctx.statusLine.setWorker(ref);
				this.ctx.syncRetryHintRow();
				this.ctx.updateEditorBorderColor();
				attachment = Promise.resolve();
			}
			this.#focusAttachment = attachment;
		}
		try {
			await attachment;
		} catch (error) {
			if (request !== this.#focusRequestSeq) return;
			if (this.#focusedAgentId === id) await this.#detachToMain();
			throw error;
		} finally {
			if (this.#focusAttachment === attachment) this.#focusAttachment = undefined;
		}
	}

	#createWorkerView(ref: AgentRef, history: { messages: readonly AgentMessage[] }): WorkerView {
		return createWorkerView(
			ref,
			this.registry,
			this.lifecycle,
			async live => {
				if (
					this.#history !== history ||
					this.#focusedAgentId !== ref.id ||
					this.registry.get(ref.id) !== this.#focusedRef ||
					this.registry.get(ref.id)?.session !== live
				)
					return;
				if (this.#attachedSession === live) {
					await this.#focusAttachment;
					return;
				}
				this.#attachedSession = live;
				const attachment = this.#attach(live);
				this.#focusAttachment = attachment;
				try {
					await attachment;
				} finally {
					if (this.#focusAttachment === attachment) this.#focusAttachment = undefined;
				}
			},
			history,
		);
	}

	/** Focus the focused agent's parent agent, falling back to the main session. No-op when unfocused. */
	async focusParent(): Promise<void> {
		if (!this.#focusedAgentId) return;
		const parentId = this.registry.get(this.#focusedAgentId)?.parentId;
		if (parentId && parentId !== MAIN_AGENT_ID && this.registry.get(parentId)) {
			return this.focusAgent(parentId);
		}
		return this.unfocus();
	}

	/** Return to the main session. No-op when unfocused. */
	async unfocus(): Promise<void> {
		// Explicit leave-main invalidates pending focus requests: without this,
		// an Esc pressed while a parked agent is still reviving would be
		// followed by the delayed focus landing anyway.
		this.#focusRequestSeq++;
		return this.#detachToMain();
	}

	/**
	 * Detach back to the main session without invalidating pending focus
	 * requests. Reactive teardown (a focused agent dying under us) must not
	 * cancel a newer explicit focus the way an explicit leave-main does.
	 */
	async #detachToMain(): Promise<void> {
		if (!this.#focusedAgentId) return;
		this.#switchDraft(MAIN_AGENT_ID);
		this.#focusedAgentId = undefined;
		this.#focusedRef = undefined;
		this.#attachedSession = undefined;
		this.#focusAttachment = undefined;
		this.#worker = undefined;
		this.#history = undefined;
		await this.#attach(this.ctx.session);
	}

	dispose(): void {
		this.ctx.syncIdleMaintenanceView(null);
		// A pending revive — or a running attachment — must not land during
		// teardown: invalidate both generations the way leave-main does.
		this.#focusRequestSeq++;
		this.#nextAttachGeneration();
		this.ctx.unsubscribe?.();
		this.ctx.unsubscribe = undefined;
		this.#focusedAgentId = undefined;
		this.#focusedRef = undefined;
		this.#attachedSession = undefined;
		this.#focusAttachment = undefined;
		this.#worker = undefined;
		this.#history = undefined;
		this.#drafts.clear();
		this.#registryUnsubscribe?.();
		this.#registryUnsubscribe = undefined;
	}
	/**
	 * Drop pending focus requests without touching the current view. Clicking
	 * the already-focused agent reaffirms it: that newer explicit act must win
	 * over an older still-reviving request.
	 */
	invalidatePendingFocus(): void {
		this.#focusRequestSeq++;
	}

	/** Start a newer attachment generation, releasing work that an older one still holds in the dispatch chain. */
	#nextAttachGeneration(): number {
		this.#attachSuperseded.resolve();
		this.#attachSuperseded = Promise.withResolvers<void>();
		return ++this.#attachGeneration;
	}

	/**
	 * Run `run` in the session-event dispatch chain while `generation` is still the current attachment.
	 * A `supersedable` run stops holding the chain once a newer attachment starts: it finishes in the
	 * background, where its own generation checks keep it from drawing.
	 */
	#runSerialized(generation: number, run: () => Promise<void>, supersedable = false): Promise<void> {
		return this.ctx.eventController.runSerialized(async () => {
			if (generation !== this.#attachGeneration) return;
			if (!supersedable) return run();
			const superseded = this.#attachSuperseded.promise;
			await Promise.race([run(), superseded]);
		});
	}

	/** Restore a failed submission to its owner even if the user has navigated away. */
	restoreDraft(
		id: string,
		text: string,
		images?: ImageContent[],
		links?: (string | undefined)[],
		options?: { replace?: boolean },
	): void {
		const active = (this.#focusedAgentId ?? MAIN_AGENT_ID) === id;
		const newer = active ? this.#composerDraft() : this.#drafts.get(id);
		if (!options?.replace && newer && (newer.text || newer.images?.length)) {
			const offset = images?.length ?? 0;
			text = [text, shiftImageMarkers(newer.text, offset)].filter(Boolean).join("\n\n");
			links = [
				...(images?.map((_image, index) => links?.[index]) ?? []),
				...(newer.images?.map((_image, index) => newer.links?.[index]) ?? []),
			];
			images = [...(images ?? []), ...(newer.images ?? [])];
		}
		if (!active) {
			this.#drafts.set(id, { text, images, links });
			return;
		}
		this.#applyDraft({ text, images, links });
	}

	#switchDraft(id: string): void {
		const previous = this.#focusedAgentId ?? MAIN_AGENT_ID;
		if (id === previous) return;
		this.#drafts.set(previous, this.#composerDraft());
		const draft = this.#drafts.get(id);
		this.#drafts.delete(id);
		// The outgoing draft is parked per agent above, not dropped: keep it out of Up recall.
		this.ctx.composer.clearDraft({ recall: false });
		if (draft) this.#applyDraft(draft);
	}

	/** The composer's draft with atoms expanded, its images and their source links. */
	#composerDraft(): WorkerDraft {
		const composer = this.ctx.composer;
		return {
			text: composer.expandedText(),
			images: [...composer.pendingImages],
			links: [...composer.pendingImageLinks],
		};
	}

	/** Make `draft` the composer's draft, images keeping the source links they were attached with. */
	#applyDraft(draft: WorkerDraft): void {
		const composer = this.ctx.composer;
		composer.setDraft(draft.text, draft.images);
		if (!draft.links) return;
		const links = composer.pendingImages.map((_image, index) => draft.links?.[index]);
		composer.pendingImageLinks.splice(0, composer.pendingImageLinks.length, ...links);
		composer.relinkImages();
	}

	#onRegistryEvent(event: RegistryEvent): void {
		if (event.ref.id !== this.#focusedAgentId) return;
		const request = this.#focusRequestSeq;
		if (event.type === "registered" && event.ref !== this.#focusedRef) {
			const previous = this.#focusedRef;
			if (
				!previous ||
				previous.kind !== "sub" ||
				previous.status !== "aborted" ||
				event.ref.kind !== previous.kind ||
				event.ref.status !== "parked" ||
				event.ref.session ||
				event.ref.parentId !== previous.parentId ||
				event.ref.sessionFile !== previous.sessionFile ||
				event.ref.createdAt !== previous.createdAt ||
				this.registry.get(event.ref.id) !== event.ref
			)
				return;
			// Reopen retires the killed ref; its new parked generation needs a fresh action target.
			this.#focusedRef = event.ref;
			this.#handedOverAt = event.ref.lifecycle?.acceptedAt;
			if (this.#history) this.#worker = this.#createWorkerView(event.ref, this.#history);
		} else if (event.ref !== this.#focusedRef) {
			return;
		}
		const ended = event.type === "removed" ? "gone" : this.#handedOver(event.ref) ? "done" : undefined;
		if (ended) {
			const ref = event.ref;
			void this.#leave(ref).then(to => {
				if (to && request === this.#focusRequestSeq)
					this.ctx.showStatus(`Agent ${ref.id} is ${ended}; returned to ${to}`);
			});
		} else if (
			event.ref.kind !== "external" &&
			event.ref.session &&
			isAgentViewSession(event.ref.session) &&
			event.ref.session !== this.#attachedSession
		) {
			const session = event.ref.session;
			this.#attachedSession = session;
			const attachment = this.#attach(session);
			this.#focusAttachment = attachment;
			void attachment
				.catch(error => {
					if (request === this.#focusRequestSeq)
						this.ctx.showError(error instanceof Error ? error.message : String(error));
				})
				.finally(() => {
					if (this.#focusAttachment === attachment) this.#focusAttachment = undefined;
				});
		} else if (!event.ref.session) {
			if (this.#attachedSession) {
				const messages = this.#attachedSession.messages;
				const toolStarts = toolExecutionStartTimes(this.#attachedSession.sessionManager.getEntries());
				this.#nextAttachGeneration();
				this.ctx.unsubscribe?.();
				this.ctx.unsubscribe = undefined;
				this.#attachedSession = undefined;
				this.#renderSnapshot(messages, toolStarts);
			}
			this.ctx.statusLine.setWorker(event.ref);
			this.ctx.syncRetryHintRow();
		}
	}

	/**
	 * Whether the focused native agent `ref` is done: a run handed its result over to whoever gave
	 * it the work. A run that hands nothing over (a reply to what the user sent it from the view)
	 * keeps the view, as does a parked or killed agent, whose history stays inspectable. The
	 * handover may land before the run's end (`status_changed`) or after it (`metadata_changed`).
	 */
	#handedOver(ref: AgentRef): boolean {
		if (ref.kind === "external" || ref.status !== "idle") return false;
		const handedOverAt = ref.lifecycle?.acceptedAt;
		return handedOverAt !== undefined && handedOverAt !== this.#handedOverAt;
	}

	/**
	 * Leave the focused agent `ref`, which ended, for its parent agent while that is live (its run
	 * open or idle), else for the main session. Reactive, as a teardown is: a pending explicit
	 * focus still wins. Resolves to where the view went; undefined when something else moved it.
	 */
	async #leave(ref: AgentRef): Promise<string | undefined> {
		const request = this.#focusRequestSeq;
		const parentId = ref.parentId === MAIN_AGENT_ID ? undefined : ref.parentId;
		const parent = parentId ? this.registry.get(parentId) : undefined;
		if (parent && (parent.status === "running" || parent.status === "idle")) {
			try {
				await this.#focus(parent.id, undefined, request);
			} catch {
				// Not viewable after all (homed on another thread, gone meanwhile): main below.
			}
			if (request !== this.#focusRequestSeq) return undefined;
			if (this.#focusedAgentId === parent.id) return parent.id;
		}
		if (request !== this.#focusRequestSeq || this.#focusedRef !== ref) return undefined;
		await this.#detachToMain();
		return "main session";
	}

	/**
	 * Draw `messages` over the main session (no live session behind them). `toolStarts` are the
	 * agent's own recorded call starts: the main session's records hold none of its calls. `renew`:
	 * the snapshot is another agent's chat, which Tern opens at its end.
	 */
	#renderSnapshot(messages: readonly AgentMessage[], toolStarts?: ReadonlyMap<string, number>, renew = false): void {
		this.ctx.syncIdleMaintenanceView();
		if (this.#history) this.#history.messages = messages;
		this.ctx.clearTransientSessionUi({ viewOnly: true });
		this.ctx.eventController.resetTranscriptAnchors();
		this.ctx.setTodos([]);
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index]!;
			if (message.role !== "toolResult" || message.toolName !== "todo") continue;
			const phases = committedTodoPhases(message);
			if (phases === undefined) continue;
			this.ctx.setTodos(phases);
			break;
		}
		// Build off-screen and swap in one commit, as a transcript replay does. A superseded replay
		// may still hold a partial staged build: drop it so none of it lands in this snapshot.
		const transcript = this.ctx.shell.transcript;
		transcript.abort();
		transcript.stage();
		// A view switch keeps terminal scrollback: no erase, and nothing already there is written twice.
		transcript.handoff(this.#focusedAgentId);
		this.ctx.transcriptBlocks = new WeakMap();
		this.ctx.pendingTools = new Map();
		this.ctx.clearPendingExecRuns();
		try {
			this.ctx.renderSessionContext(
				{
					messages: [...messages],
					models: {},
					injectedTtsrRules: [],
					mode: "none",
				},
				toolStarts ? { toolStarts } : undefined,
			);
			transcript.commit({ renew });
			this.#snapshotShown = true;
		} catch (error) {
			transcript.abort();
			throw error;
		}
		this.ctx.initialChatRendered = true;
	}

	async #attachExternal(ref: AgentRef): Promise<void> {
		const generation = this.#nextAttachGeneration();
		this.ctx.syncIdleMaintenanceView();
		this.ctx.unsubscribe?.();
		this.ctx.statusLine.setWorker(ref);
		let epoch = 0;
		let tail = Promise.resolve();
		let renderer = this.#createEventRenderer(() => generation === this.#attachGeneration && epoch === 0);
		const receive = (update: ExternalAgentViewEvent): void => {
			if (generation !== this.#attachGeneration) return;
			if (update.type === "reset") {
				++epoch;
				const resetEpoch = epoch;
				renderer = this.#createEventRenderer(() => generation === this.#attachGeneration && resetEpoch === epoch);
				this.ctx.eventController.resetTranscriptAnchors();
			}
			const receivedEpoch = epoch;
			tail = tail
				.then(async () => {
					if (generation !== this.#attachGeneration || receivedEpoch !== epoch) return;
					if (update.type === "reset") {
						this.#renderSnapshot(update.messages);
						if (ref.status === "running") {
							this.ctx.ensureWorkingRow();
							setTerminalTitleState("working");
						} else {
							setTerminalTitleState("idle");
						}
						for (const event of update.events) {
							if (generation !== this.#attachGeneration || receivedEpoch !== epoch) return;
							await renderer.handleEvent(event);
						}
					} else {
						await renderer.handleEvent(update.event);
					}
					if (generation !== this.#attachGeneration || receivedEpoch !== epoch) return;
					this.ctx.statusLine.setWorker(ref);
					this.ctx.syncRetryHintRow();
					this.ctx.updateEditorBorderColor();
				})
				.catch(error => {
					if (generation === this.#attachGeneration)
						this.ctx.showError(error instanceof Error ? error.message : String(error));
				});
		};
		this.ctx.unsubscribe = ref.external!.subscribe(receive);
		await tail;
	}

	/** Both backends may attach after message_start or reconnect into a partial turn. */
	#createEventRenderer(isCurrent: () => boolean) {
		let assistantStreamSynced = false;
		const restoreAssistant = async (message: AssistantMessage): Promise<void> => {
			if (!isCurrent()) return;
			const streaming = this.ctx.streaming;
			if (!assistantStreamSynced || !streaming || !this.ctx.shell.transcript.blocks().includes(streaming.block)) {
				assistantStreamSynced = true;
				await this.ctx.eventController.handleEvent({ type: "message_start", message });
				if (!isCurrent()) return;
			}
			await this.ctx.eventController.syncAssistantMessage(message);
			if (isCurrent()) this.ctx.eventController.restorePendingToolResults();
		};
		/** `streamMessage` is the session's live reply read when `event` arrived, when the backend exposes it. */
		const handleEvent = async (event: AgentSessionEvent, streamMessage?: AgentMessage | null): Promise<void> => {
			if (!isCurrent()) return;
			if (event.type === "message_start" && event.message.role === "assistant") {
				assistantStreamSynced = true;
			} else if (
				(event.type === "message_update" || event.type === "message_end") &&
				event.message.role === "assistant" &&
				!assistantStreamSynced
			) {
				if (event.type === "message_end") await restoreAssistant(event.message);
				else {
					assistantStreamSynced = true;
					// A replay `start` opens the message itself via the restart path.
					if (event.assistantMessageEvent?.type !== "start") {
						await this.ctx.eventController.handleEvent({ type: "message_start", message: event.message });
					}
				}
				if (!isCurrent()) return;
			} else if (
				event.type === "tool_execution_start" &&
				!assistantStreamSynced &&
				streamMessage?.role === "assistant"
			) {
				await restoreAssistant(streamMessage);
				if (!isCurrent()) return;
			}
			if (event.type === "message_end" && event.message.role === "assistant") assistantStreamSynced = false;
			await this.ctx.eventController.handleEvent(event);
		};
		return { handleEvent, restoreAssistant };
	}

	/** Retarget core, both directions: swap subscription, transcript, and status line onto `target`. */
	async #attach(target: AgentViewSession): Promise<void> {
		const generation = this.#nextAttachGeneration();
		this.ctx.hud.status.background.inView.set(target === this.ctx.session);
		this.ctx.hud.jobs.inView.set(target === this.ctx.session);
		this.ctx.hud.tangents.viewed.set(target === this.ctx.session ? undefined : this.#focusedAgentId);
		this.ctx.syncIdleMaintenanceView(target);
		try {
			// Ahead of the view's own subscription: a start records its row before the view draws it.
			this.ctx.eventController.watchCompactionRows(target);
			this.ctx.unsubscribe?.();
			// Leaving main keeps its view to show again; the reset below would end it.
			if (target !== this.ctx.session && !this.#snapshotShown) this.ctx.parkView();
			this.ctx.clearTransientSessionUi({ viewOnly: true });
			this.ctx.eventController.resetTranscriptAnchors();
			const renderer = this.#createEventRenderer(() => generation === this.#attachGeneration);
			// Events are numbered as they arrive and queued behind the rebuild, which is queued in
			// this same tick: no handler runs in the middle of it, and it drops each event its own
			// reads of `target` already show, so nothing is drawn twice or into a replaced chat.
			let arrivals = 0;
			let shown: ShownByRebuild | undefined;
			this.ctx.unsubscribe = target.subscribe(event => {
				const arrival = ++arrivals;
				const streamMessage = target.agent.state.streamMessage;
				return this.#runSerialized(generation, async () => {
					if (shown?.(event, arrival)) return;
					await renderer.handleEvent(event, streamMessage);
				});
			});
			this.ctx.eventController.watchRequests(target);
			let restored: Promise<void> | undefined;
			// A rebuild a newer attachment superseded (one still resolving links) must not hold back
			// that attachment's own rebuild.
			await this.#runSerialized(
				generation,
				async () => {
					const rebuilt = await this.#rebuild(target, generation, () => arrivals, renderer.restoreAssistant);
					shown = rebuilt?.shown;
					restored = rebuilt?.restored;
				},
				true,
			);
			await restored;
			if (generation !== this.#attachGeneration) return;
			await this.ctx.reloadTodos(target);
			if (generation !== this.#attachGeneration) return;
			this.ctx.updatePendingMessagesDisplay();
			this.ctx.updateEditorBorderColor();
			this.#reportViewChange(target);
		} catch (error) {
			if (generation === this.#attachGeneration) {
				this.#switchDraft(MAIN_AGENT_ID);
				this.#focusedAgentId = undefined;
				this.#focusedRef = undefined;
				this.#attachedSession = undefined;
				this.#worker = undefined;
				this.#history = undefined;
				// Keep a failed main replay subscribed; never recursively recover it.
				if (target !== this.ctx.session) {
					try {
						await this.#attach(this.ctx.session);
					} catch (recoveryError) {
						throw new AggregateError(
							[error, recoveryError],
							"Focus attachment and main-session recovery both failed",
						);
					}
				}
			}
			throw error;
		}
	}

	/** Tell the main session's extensions which agent the view now shows, once per actual change. */
	#reportViewChange(target: AgentViewSession): void {
		const agentId = this.#focusedAgentId;
		const previousAgentId = this.#shownAgentId;
		if (agentId === previousAgentId) return;
		this.#shownAgentId = agentId;
		void this.ctx.session.extensionRunner?.emit({
			type: "agent_view_changed",
			agentId,
			previousAgentId,
			sessionId: target.sessionManager.getSessionId(),
		});
	}

	/**
	 * Rebuild the view of `target` from its own state (run status, transcript, buffered tool
	 * results) as one run of the serialized dispatch chain, and queue the restore of its live reply
	 * and running tools (`restored`) behind the events that arrived by then, so an older reply
	 * ending in between is drawn first. `shown` says which events, numbered by `arrivals` as they
	 * came in, those reads already show. Undefined when a newer attachment took over.
	 */
	async #rebuild(
		target: AgentViewSession,
		generation: number,
		arrivals: () => number,
		restoreAssistant: (message: AssistantMessage) => Promise<void>,
	): Promise<{ shown: ShownByRebuild; restored: Promise<void> } | undefined> {
		// A tool result emitted while nothing listened must be in the transcript rebuilt below.
		await target.settleInFlightMessagePersistence();
		if (generation !== this.#attachGeneration) return undefined;
		this.ctx.statusLine.setSession(target, this.#focusedAgentId);
		// Reset run bookkeeping before replay populates pending tool handles.
		const statusRead = arrivals();
		// A run paused between loops (awaiting jobs, child agents or queued input) is
		// still active: its working row stays, not idle because nothing streams.
		const runOpen = target.agent.state.isStreaming || target.runStartedAt !== undefined;
		this.ctx.eventController.retargetView(target, runOpen);
		if (runOpen) {
			await this.ctx.eventController.handleEvent({ type: "agent_start" });
			if (generation !== this.#attachGeneration) return undefined;
			if (!target.isStreaming) this.ctx.eventController.showAsyncWait();
			else this.ctx.eventController.restoreAdvisorWait();
		}
		if (!target.isCompacting) {
			this.ctx.eventController.clearStaleAutoCompactionSpec(target);
		} else {
			const tracked = this.ctx.eventController.compactionWorkingSpec(target);
			if (tracked) {
				this.ctx.showWorking(tracked.kind, {
					...tracked.spec,
					interruptKey: this.ctx.maintenanceInterruptKey(),
				});
			}
		}
		if (generation !== this.#attachGeneration) return undefined;
		const replayed = new Map<unknown, AgentMessage[]>();
		const resultTools = new Set<string>();
		// A view switch keeps terminal scrollback: no erase, and nothing already there is written twice.
		this.ctx.shell.transcript.handoff(this.#focusedAgentId);
		await this.ctx.renderInitialMessages({
			isCurrent: () => generation === this.#attachGeneration,
			renew: true,
			focus: true,
			onCommit: context => {
				this.#snapshotShown = false;
				for (const message of context.messages) {
					const key = transcriptKey(message);
					const colliding = replayed.get(key);
					if (colliding) colliding.push(message);
					else replayed.set(key, [message]);
					if (message.role === "toolResult") resultTools.add(message.toolCallId);
				}
			},
		});
		if (generation !== this.#attachGeneration) return undefined;
		this.ctx.eventController.restorePendingToolResults();

		// Read and queued in one tick: every event up to `liveRead` runs before the restore, every
		// later one after it.
		const liveRead = arrivals();
		const live = target.agent.state.streamMessage;
		const running = target.activeToolExecutionUpdates();
		const restored = this.#runSerialized(generation, async () => {
			if (live?.role === "assistant") await restoreAssistant(live);
			else this.ctx.eventController.restorePendingReply(target);
			for (const event of running) {
				if (generation !== this.#attachGeneration) return;
				await this.ctx.eventController.handleEvent(event);
			}
		});
		const shown: ShownByRebuild = (event, arrival) => {
			switch (event.type) {
				case "agent_start":
					// The status read started this run, or found it already over.
					return arrival <= statusRead;
				case "tool_execution_start":
					// The replay drew this call with its result. Its updates and end still count (a
					// detached task's persisted result says "running" and its job keeps reporting), as
					// does a later retry of the same call id.
					return arrival <= liveRead && resultTools.has(event.toolCallId);
				case "tool_execution_update":
					// `running` holds each running tool's newest update.
					return arrival <= liveRead;
				case "message_start":
				case "message_update":
				case "message_end":
					// The replay drew this message as persisted. A reply still streaming at `liveRead`
					// is `live`, drawn by the restore; one that ended by then is drawn by its own end.
					return (
						replayedIncludes(replayed, event.message) ||
						(event.message.role === "assistant" && event.type !== "message_end" && arrival <= liveRead)
					);
				default:
					return false;
			}
		};
		return { shown, restored };
	}
}
