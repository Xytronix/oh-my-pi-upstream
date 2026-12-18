import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { Effort, type AssistantMessage, type ToolCall } from "@oh-my-pi/pi-ai";
import { getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { SubagentLifecyclePayload, SubagentProgressPayload } from "../../src/task/session-observer-registry";
import { getBlobsDir, isRecord, logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { AgentRegistry } from "../../src/registry/agent-registry";
import {
	SUPERVISOR_JOB_ENTRY,
	SupervisorJobs,
	type SupervisorJobCompletion,
	workerResultPrompt,
} from "../../src/registry/supervisor-jobs";
import type { WorkerResultMode } from "../../src/worker-result";
import { blobPackPath, parseBlobPackRef } from "../../src/session/blob-store";
import { SessionManager } from "../../src/session/session-manager";
import { MemorySessionStorage } from "../../src/session/session-storage";
import {
	TASK_SUBAGENT_EVENT_CHANNEL,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
	TASK_SUBAGENT_PROGRESS_CHANNEL,
} from "../../src/task/types";
import { EventBus } from "../../src/utils/event-bus";
import { cfgSupervisorMcpUrl } from "@oh-my-pi/pi-coding-agent/config/fork-settings";
import { createAgentHubRuntime } from "../../src/modes/agent-hub-runtime";
import { agentTranscriptSource } from "../../src/modes/agent-hub-runtime";
import { initTheme } from "../../src/ui/theme/service";
import { AgentTranscriptViewer } from "../../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../../src/ui/overlays/panels/agent-transcript-viewer-model";
import type { ExternalAgentViewEvent } from "../../src/registry/agent-hub-types";
import { mountAgentHub } from "../helpers/agent-hub";
import { type LayerTerminal, mountLayer } from "../helpers/layer-terminal";
import { cancelAgentRegistration } from "../../src/async/job-control";
import { AGENT_KILL_LABEL } from "../../src/session/messages";
import type { ToolSession } from "../../src/tools";
import { RemoteTool } from "../../src/tools/remote";
import { UiHelpers } from "../../src/modes/utils/ui-helpers";
import { createInteractiveModeContext, renderTranscript } from "../helpers/interactive-mode-context";

interface Request {
	params: { name: string; arguments: Record<string, unknown> };
}

type Reply = Record<string, unknown> | Error | Promise<Record<string, unknown>>;

class SupervisorPeer {
	readonly calls: Request["params"][] = [];
	readonly pages: Reply[] = [];
	metadata: Record<string, unknown> = { machine: "worker-host" };
	status = "running";
	report = "Finished remotely";
	cancelResponse: Reply = { status: "canceled", canceled: true };
	exitCode?: number;
	statusError?: Error;
	resultError?: Error;
	blockRead?: Promise<void>;
	onRead?: () => void;
	onEvents?: () => void;
	promptResponse?: Reply;
	/** Undefined keeps ack unexpected. `{}` echoes a valid receipt; an Error fails the call. */
	ackResponse?: Reply;
	linkResponse?: Reply;
	nextJobId = "sub_bridge";
	/** Rows `jobs` lists, newest first. */
	jobs: Record<string, unknown>[] = [];
	/** Several jobs at once: each `run` gets its own metadata and status, and its events close once it ends. */
	readonly own = new Map<string, { metadata: Record<string, unknown>; status: string }>();
	perJob = false;
	/** Keyed launches by `idempotency_key`: a repeated key replays the job it launched, as the Supervisor does. */
	readonly keyed = new Map<string, Record<string, unknown>>();
	/** Final report text per `own` job; others report `Report of <id>`. */
	readonly ownReports = new Map<string, string>();
	readonly fetch: FetchImpl = async (_input, init) => {
		const { params } = JSON.parse(String(init?.body)) as Request;
		this.calls.push(params);
		this.onRead?.();
		if (this.blockRead) await this.blockRead;
		let payload: Record<string, unknown>;
		switch (params.name) {
			case "run": {
				const key = params.arguments.idempotency_key;
				const launched = typeof key === "string" ? this.keyed.get(key) : undefined;
				if (launched) {
					const status = this.own.get(String(launched.job_id))?.status ?? this.status;
					payload = { ...launched, status, idempotency_key: key, idempotent_replay: true };
					break;
				}
				this.metadata = {
					...this.metadata,
					job_id: this.nextJobId,
					status: this.status,
					parent_session_id: params.arguments.parent_session_id,
					root_session_id: params.arguments.root_session_id,
					parent_agent_id: params.arguments.parent_agent_id,
					parent_tool_call_id: params.arguments.parent_tool_call_id,
					steerable: params.arguments.steerable === true,
				};
				payload = this.metadata;
				if (typeof key === "string") this.keyed.set(key, { ...this.metadata });
				if (this.perJob) this.own.set(this.nextJobId, { metadata: { ...this.metadata }, status: this.status });
				break;
			}
			case "events": {
				const own = this.own.get(String(params.arguments.job_id));
				if (own) {
					payload = {
						...own.metadata,
						status: own.status,
						from_cursor: params.arguments.after,
						next_cursor: params.arguments.after,
						reset: false,
						has_more: false,
						stream_closed: own.status !== "running",
						events: [],
					};
					break;
				}
				this.onEvents?.();
				const reply = await this.pages.shift();
				if (reply instanceof Error) throw reply;
				if (!reply) throw new Error("Unexpected event poll in fixture");
				payload = {
					...this.metadata,
					job_id: params.arguments.job_id,
					status: this.status,
					from_cursor: params.arguments.after,
					next_cursor: params.arguments.after,
					reset: false,
					has_more: false,
					stream_closed: false,
					events: [],
					...reply,
				};
				break;
			}
			case "cancel": {
				const reply = await this.cancelResponse;
				if (reply instanceof Error) throw reply;
				if (typeof reply.status === "string") this.status = reply.status;
				payload = { job_id: "sub_bridge", ...reply };
				break;
			}
			case "status":
			case "result": {
				const readError = params.name === "status" ? this.statusError : this.resultError;
				if (readError) throw readError;
				const own = this.own.get(String(params.arguments.job_id));
				if (own) {
					payload = { ...own.metadata, status: own.status };
					if (params.name === "result")
						payload = {
							...payload,
							report: this.ownReports.get(String(own.metadata.job_id)) ?? `Report of ${own.metadata.job_id}`,
							exit_code: own.status === "done" ? 0 : -1,
						};
					break;
				}
				payload =
					params.name === "result"
						? {
								...this.metadata,
								job_id: params.arguments.job_id,
								status: this.status,
								report: this.report,
								exit_code: this.exitCode ?? (this.status === "done" ? 0 : -1),
							}
						: { job_id: params.arguments.job_id, ...this.metadata, status: this.status };
				break;
			}
			case "jobs": {
				const offset = Number(params.arguments.offset ?? 0);
				const limit = Number(params.arguments.limit ?? 50);
				const end = offset + limit;
				payload = {
					jobs: this.jobs.slice(offset, end),
					count: Math.min(limit, Math.max(0, this.jobs.length - offset)),
					total: this.jobs.length,
					offset,
					...(end < this.jobs.length ? { next_offset: end } : {}),
				};
				break;
			}
			case "prompt": {
				if (this.status !== "running") throw new Error("Job has ended");
				const reply = await this.promptResponse;
				if (reply instanceof Error) throw reply;
				payload = reply ?? { job_id: params.arguments.agent_id, delivered: true, mode: params.arguments.mode };
				break;
			}
			case "ack_capture": {
				if (this.ackResponse === undefined) throw new Error(`Unexpected Supervisor operation ${params.name}`);
				const reply = await this.ackResponse;
				if (reply instanceof Error) throw reply;
				payload = {
					...params.arguments,
					status: this.status,
					capture_acknowledged: true,
					...reply,
				};
				break;
			}
			case "link": {
				const reply = await this.linkResponse;
				if (reply instanceof Error) throw reply;
				payload = { job_id: params.arguments.job_id, linked: 1, ...reply };
				break;
			}
			default:
				throw new Error(`Unexpected Supervisor operation ${params.name}`);
		}
		return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
	};
}

interface Fixture {
	service: SupervisorJobs;
	manager: SessionManager;
	storage: MemorySessionStorage;
	registry: AgentRegistry;
	settings: Settings;
	bus: EventBus;
	rootBus: EventBus;
	peer: SupervisorPeer;
	lifecycle: SubagentLifecyclePayload[];
	rootLifecycle: SubagentLifecyclePayload[];
	context: { epoch: number };
	onComplete?: (completion: SupervisorJobCompletion) => Promise<void>;
}

const services: SupervisorJobs[] = [];
const managers = new Set<SessionManager>();

beforeAll(() => initTheme());
beforeEach(() => vi.useFakeTimers());
afterEach(async () => {
	for (const service of services.splice(0)) service.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all([...managers].map(manager => manager.close()));
	managers.clear();
});

function bindService(fixture: Omit<Fixture, "service">): SupervisorJobs {
	const service = new SupervisorJobs({
		sessionManager: fixture.manager,
		registry: fixture.registry,
		settings: fixture.settings,
		eventBus: fixture.bus,
		subagentEventBus: fixture.rootBus,
		fetch: fixture.peer.fetch,
		onComplete: fixture.onComplete,
		getDeliveryEpoch: () => fixture.context.epoch,
	});
	services.push(service);
	return service;
}

function fixture(onComplete?: (completion: SupervisorJobCompletion) => Promise<void>): Fixture {
	const storage = new MemorySessionStorage();
	const manager = SessionManager.create("/cwd", "/sessions", storage);
	managers.add(manager);
	const bus = new EventBus();
	const rootBus = new EventBus();
	const lifecycle: SubagentLifecyclePayload[] = [];
	const rootLifecycle: SubagentLifecyclePayload[] = [];
	bus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, value => lifecycle.push(value as SubagentLifecyclePayload));
	rootBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, value => rootLifecycle.push(value as SubagentLifecyclePayload));
	const deps = {
		manager,
		storage,
		bus,
		rootBus,
		lifecycle,
		rootLifecycle,
		onComplete,
		context: { epoch: 0 },
		registry: new AgentRegistry(),
		settings: Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" }),
		peer: new SupervisorPeer(),
	};
	return { ...deps, service: bindService(deps) };
}

async function start(f: Fixture): Promise<void> {
	await f.service.start(
		{ parentSessionId: f.manager.getSessionId(), parentAgentId: "Main", parentToolCallId: "spawn-call" },
		{
			prompt: "Compute the remote result",
			steerable: true,
		},
	);
}

async function poll(f: Fixture, page: Reply): Promise<SubagentProgressPayload> {
	f.peer.pages.push(page);
	const next = Promise.withResolvers<SubagentProgressPayload>();
	const stop = f.bus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, value => {
		stop();
		next.resolve(value as SubagentProgressPayload);
	});
	vi.advanceTimersByTime(1000);
	return next.promise;
}

async function pollNow(f: Fixture, page: Reply): Promise<SubagentProgressPayload> {
	f.peer.pages.push(page);
	const next = Promise.withResolvers<SubagentProgressPayload>();
	const stop = f.bus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, value => {
		stop();
		next.resolve(value as SubagentProgressPayload);
	});
	vi.advanceTimersByTime(0);
	return next.promise;
}

async function settleMicrotasksUntil(predicate: () => boolean): Promise<void> {
	for (let step = 0; step < 1000; step++) {
		if (predicate()) return;
		await Promise.resolve();
	}
	throw new Error("Supervisor delivery did not reach the expected state");
}

/** `crash` drops whatever the observer had not journaled yet, as a killed process would. */
async function reopen(f: Fixture, options: { crash?: boolean } = {}): Promise<void> {
	const sessionFile = f.manager.getSessionFile()!;
	let durable: string | undefined;
	if (options.crash) {
		await f.manager.flush();
		durable = await f.storage.readText(sessionFile);
	}
	f.service.dispose();
	await f.manager.close();
	managers.delete(f.manager);
	if (durable !== undefined) await f.storage.writeText(sessionFile, durable);
	f.manager = await SessionManager.open(sessionFile, "/sessions", f.storage, {
		initialCwd: "/cwd",
		suppressBreadcrumb: true,
	});
	managers.add(f.manager);
	f.service = bindService(f);
	await f.service.restore();
}

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "openai",
		model: "observed-model",
		usage: {
			input: 3,
			output: 4,
			cacheRead: 2,
			cacheWrite: 1,
			totalTokens: 10,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1000,
	};
}

function assistantTexts(text: string): string[] {
	return (Bun.JSONL.parse(text) as unknown[]).flatMap(entry => {
		if (
			!isRecord(entry) ||
			!isRecord(entry.message) ||
			entry.message.role !== "assistant" ||
			!Array.isArray(entry.message.content)
		)
			return [];
		return entry.message.content.flatMap(block =>
			isRecord(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : [],
		);
	});
}

describe("Supervisor execution projection", () => {
	it("keeps streaming persistence bounded and recovers a completed message once at the durable cursor", async () => {
		const f = fixture();
		await start(f);
		let text = "";
		for (let index = 1; index <= 12; index++) {
			text += "x".repeat(4000);
			await poll(f, {
				next_cursor: index,
				events: [
					{
						cursor: index,
						event: {
							type: "message_update",
							message: assistant(text),
							assistantMessageEvent: {
								type: "text_delta",
								delta: "x".repeat(4000),
								contentIndex: 0,
								partial: assistant(text),
							},
						},
					},
				],
			});
		}
		const progress = await poll(f, {
			next_cursor: 14,
			events: [
				{ cursor: 13, event: { type: "message_end", message: assistant(text) } },
				{ cursor: 14, event: { type: "agent_end", messages: [assistant(text)] } },
			],
		});
		expect(progress.progress.tokens).toBe(8);
		const before = await f.service.getRef("sub_bridge")!.external!.readTranscript(0);
		expect(assistantTexts(before!.text)).toEqual([text]);
		const persisted = await f.storage.readText(f.manager.getSessionFile()!);
		// A durable append grows with completed content, not the sum of every streamed prefix.
		expect(Buffer.byteLength(persisted)).toBeLessThan(text.length * 3);
		await reopen(f);
		await start(f); // Re-execution of the same parent tool call must recover its receipt, not spawn again.
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
		const recovered = await f.service.getRef("sub_bridge")!.external!.readTranscript(0);
		expect(assistantTexts(recovered!.text)).toEqual([text]);
		const after = await poll(f, {});
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBe(14);
		expect(after.progress.requests).toBe(1);
	});

	it("retains the running row until terminal capture closes and its final page drains", async () => {
		const f = fixture();
		await start(f);
		f.peer.status = "done";
		await poll(f, {});
		expect(f.lifecycle.map(event => event.status)).toEqual(["started"]);
		expect(f.service.getRef("sub_bridge")?.status).toBe("running");
		expect(f.peer.calls.filter(call => call.name === "result")).toHaveLength(0);
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			has_more: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("first") } }],
		});
		expect(f.lifecycle.map(event => event.status)).toEqual(["started"]);
		await poll(f, {
			next_cursor: 2,
			stream_closed: true,
			events: [{ cursor: 2, event: { type: "message_end", message: assistant("final") } }],
		});
		expect(f.lifecycle.map(event => event.status)).toEqual(["started", "completed"]);
		expect(f.rootLifecycle.map(event => event.status)).toEqual(["started", "completed"]);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"first",
			"final",
		]);
	});

	it("draws a final answer that is also the result report once in the job's view, as the result card", async () => {
		const report = JSON.stringify({ verdict: "clean", reviewed_head: "01cdc8ed", summary: "Nothing blocks." });
		const f = fixture();
		await start(f);
		f.peer.status = "done";
		f.peer.report = report;
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant(report) } }],
		});
		const updates: ExternalAgentViewEvent[] = [];
		const external = f.service.getRef("sub_bridge")!.external!;
		external.subscribe(update => updates.push(update));
		const snapshot = updates.at(-1);
		if (snapshot?.type !== "reset") throw new Error("the view published no snapshot");
		expect(snapshot.messages).toEqual([
			{ ...assistant(report), content: [] },
			expect.objectContaining({
				role: "custom",
				customType: "supervisor-result",
				content: report,
				details: expect.objectContaining({ status: "done", name: "ComputeRemote" }),
			}),
		]);
		// The durable transcript, which model reads use, keeps the answer.
		expect(assistantTexts((await external.readTranscript(0))!.text)).toEqual([report]);

		// The subagent view draws the snapshot as the focus controller does: one representation.
		const ctx = createInteractiveModeContext({ settings: Settings.isolated() });
		new UiHelpers(ctx).renderSessionContext({
			messages: [...snapshot.messages],
			models: {},
			injectedTtsrRules: [],
			mode: "none",
		});
		const drawn = renderTranscript(ctx, 160).join("\n");
		expect(drawn.match(/verdict/g)).toHaveLength(1);
		expect(drawn).toContain("verdict: clean");
		expect(drawn).not.toContain('{"verdict"');
	});

	it("shows a current Supervisor wait even without cursor movement and clears it after recovery", async () => {
		const f = fixture();
		await start(f);
		const retry = { startedAtMs: Date.now(), delayMs: 60000, attempt: 1, maxAttempts: 5, errorMessage: "429" };
		const page = { next_cursor: 0, events: [] };
		const blocked = await poll(f, { ...page, retry_state: retry });
		expect(blocked.progress.retryState).toEqual(retry);
		const deadline = new Date(retry.startedAtMs + 30000);
		const paused = await poll(f, {
			...page,
			retry_state: { ...retry, recoveryAttempt: 1 },
			deadline: deadline.toISOString(),
		});
		expect(paused.progress.retryState).toMatchObject({ recoveryAttempt: 1, deadlineMs: deadline.getTime() });
		const resumed = await poll(f, { ...page, retry_state: null, quota_recoveries: 1 });
		expect(resumed.progress.quotaRecoveries).toBe(1);
		expect(resumed.progress.retryState).toBeUndefined();
		expect(resumed.progress.status).toBe("running");
	});

	it("marks the execution as a fallback with the selector it replaced", async () => {
		const f = fixture();
		f.peer.metadata = {
			...f.peer.metadata,
			model_requested: "@smol",
			model_resolved: "anthropic/claude-haiku-5-5",
			thinking: "xhigh",
			fallback: true,
			fallback_from: "factory-droid/claude-haiku-5-5:low",
		};
		await start(f);
		const progress = await poll(f, { next_cursor: 1, events: [{ cursor: 1, event: { type: "model_changed" } }] });
		expect(progress.execution).toMatchObject({
			model: "anthropic/claude-haiku-5-5",
			fallback: true,
			fallbackFrom: "factory-droid/claude-haiku-5-5:low",
		});
		expect(progress.progress.resolvedModelIsFallback).toBe(true);
	});

	it("invalidates unknown execution metadata and projects resolved effort instead of the auto selector", async () => {
		const f = fixture();
		f.peer.metadata = { ...f.peer.metadata, model_resolved: "old/model", thinking: "low" };
		await start(f);
		delete f.peer.metadata.model_resolved;
		delete f.peer.metadata.thinking;
		f.peer.metadata.model_requested = "old/model:high";
		const unknown = await poll(f, { next_cursor: 1, events: [{ cursor: 1, event: { type: "model_changed" } }] });
		expect(unknown.execution?.model).toBeUndefined();
		expect(unknown.execution?.thinking).toBeUndefined();
		expect(f.service.getRef("sub_bridge")?.history?.resolvedModel).toBeUndefined();
		const events: unknown[] = [];
		f.bus.on(TASK_SUBAGENT_EVENT_CHANNEL, value => events.push(value));
		f.peer.metadata.model_resolved = "new/model";
		f.peer.metadata.thinking = "high";
		const actual = await poll(f, {
			next_cursor: 2,
			events: [
				{
					cursor: 2,
					event: {
						type: "thinking_level_changed",
						thinkingLevel: "auto",
						configured: "auto",
						resolved: "high",
					},
				},
			],
		});
		expect(actual.progress.resolvedThinkingLevel).toBe(Effort.High);
		expect(events).toContainEqual({
			id: "sub_bridge",
			event: { type: "thinking_level_changed", thinkingLevel: "high" },
		});
	});

	it("resets old transcript cursors even when replacement content has the same or a larger size", async () => {
		const f = fixture();
		await start(f);
		await poll(f, {
			next_cursor: 10,
			events: [{ cursor: 10, event: { type: "message_end", message: assistant("old") } }],
		});
		const reader = f.service.getRef("sub_bridge")!.external!;
		const old = await reader.readTranscript(0);
		await poll(f, {
			from_cursor: 0,
			next_cursor: 5,
			reset: true,
			events: [{ cursor: 5, event: { type: "message_end", message: assistant("new") } }],
		});
		const equal = await reader.readTranscript(old!.newSize);
		expect(equal).toMatchObject({ reset: true });
		expect(assistantTexts(equal!.text)).toEqual(["new"]);
		expect(await reader.readTranscript(equal!.newSize)).toMatchObject({ text: "", newSize: equal!.newSize });
		const largerText = "replacement".repeat(200);
		await poll(f, {
			from_cursor: 0,
			next_cursor: 8,
			reset: true,
			events: [{ cursor: 8, event: { type: "message_end", message: assistant(largerText) } }],
		});
		const larger = await reader.readTranscript(equal!.newSize);
		expect(larger).toMatchObject({ reset: true });
		expect(assistantTexts(larger!.text)).toEqual([largerText]);
		await reopen(f);
		expect(await f.service.getRef("sub_bridge")!.external!.readTranscript(larger!.newSize)).toMatchObject({
			text: "",
			newSize: larger!.newSize,
		});
	});

	it("does not turn a failed cancel into termination and still captures final output after acknowledgement", async () => {
		const f = fixture();
		await start(f);
		f.peer.cancelResponse = new Error("cancel unavailable");
		await expect(f.service.getRef("sub_bridge")!.external!.cancel()).rejects.toThrow();
		expect(f.service.getRef("sub_bridge")?.status).toBe("running");
		f.peer.cancelResponse = { status: "canceled", canceled: true };
		await f.service.getRef("sub_bridge")!.external!.cancel();
		expect(f.lifecycle.map(event => event.status)).toEqual(["started"]);
		await poll(f, {
			next_cursor: 1,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("cleanup output") } }],
		});
		expect(f.service.getRef("sub_bridge")?.status).toBe("running");
		await poll(f, { stream_closed: true });
		expect(f.service.getRef("sub_bridge")?.status).toBe("aborted");
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"cleanup output",
		]);
		expect(f.lifecycle.map(event => event.status)).toEqual(["started", "aborted"]);
	});

	it("reconnects without false failure and fences old controls when the endpoint or root changes", async () => {
		const f = fixture();
		await start(f);
		const oldControls = f.service.getRef("sub_bridge")!.external!;
		const disconnected = await poll(f, new Error("offline"));
		expect(disconnected.execution?.connection).toBe("disconnected");
		expect(disconnected.progress.status).toBe("running");
		const connected = await poll(f, {});
		expect(connected.execution?.connection).toBe("connected");
		cfgSupervisorMcpUrl.override(f.settings, "https://other-supervisor.test/mcp");
		await f.service.restore();
		expect(f.service.getRef("sub_bridge")).toBeUndefined();
		await expect(oldControls.cancel()).rejects.toThrow();
		await expect(oldControls.readTranscript(0)).rejects.toThrow();
		expect(f.peer.calls.filter(call => call.name === "cancel")).toHaveLength(0);
		cfgSupervisorMcpUrl.override(f.settings, "https://supervisor.test/mcp");
		await f.service.restore();
		await expect(oldControls.readTranscript(0)).rejects.toThrow();
		await expect(oldControls.cancel()).rejects.toThrow();
		const rootControls = f.service.getRef("sub_bridge")!.external!;
		await f.manager.newSession();
		await f.service.restore();
		expect(f.registry.list()).toEqual([]);
		await expect(rootControls.steer("wrong root")).rejects.toThrow();
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
	});

	it("rejects a malformed event cursor without committing its message or skipping the retry", async () => {
		const f = fixture();
		await start(f);
		await poll(f, {
			next_cursor: 2,
			events: [{ cursor: 3, event: { type: "message_end", message: assistant("must not commit") } }],
		});
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([]);
		await poll(f, {
			next_cursor: 3,
			events: [{ cursor: 3, event: { type: "message_end", message: assistant("retry accepted") } }],
		});
		expect(f.peer.calls.filter(call => call.name === "events").map(call => call.arguments.after)).toEqual([0, 0]);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"retry accepted",
		]);
	});

	it("retains one capture-incomplete diagnostic across polling, recovery and terminal result capture", async () => {
		const f = fixture();
		await start(f);
		f.peer.metadata.capture_error = "EIO while writing remote stdout";
		const partial = await poll(f, {});
		expect(partial.progress.lastIntent).toContain("EIO");
		await poll(f, {});
		await reopen(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		const transcript = (await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!;
		const entries = Bun.JSONL.parse(transcript.text) as unknown[];
		const notes = entries.filter(
			entry => isRecord(entry) && isRecord(entry.message) && entry.message.customType === "supervisor-capture-error",
		);
		expect(notes).toHaveLength(1);
		expect(notes[0]).toMatchObject({ message: { details: { captureError: "EIO while writing remote stdout" } } });
		expect(f.lifecycle.at(-1)?.status).toBe("completed");
		expect(await f.service.inspect("sub_bridge", "result")).toMatchObject({
			capture_error: "EIO while writing remote stdout",
		});
		const finalTranscript = (await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!;
		expect(finalTranscript.newSize).toBe(transcript.newSize);
	});

	it("does not redeliver a root result when restart occurs after injection but before its acknowledgement", async () => {
		const injected = Promise.withResolvers<void>();
		const releaseReceipt = Promise.withResolvers<void>();
		let deliveries = 0;
		const f = fixture(async completion => {
			deliveries++;
			f.manager.appendCustomMessageEntry("async-result", "delivered", true, {
				supervisorJobs: [
					{
						jobId: completion.link.jobId,
						rootSessionId: completion.link.rootSessionId,
						endpointId: completion.link.endpointId,
					},
				],
			});
			await f.manager.flush();
			injected.resolve();
			await releaseReceipt.promise;
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		vi.advanceTimersByTime(1000);
		await injected.promise;
		await reopen(f);
		f.service.replay();
		f.service.replay();
		vi.advanceTimersByTime(1000);
		expect(deliveries).toBe(1);
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
		releaseReceipt.resolve();
	});
});

function journalActions(manager: SessionManager): string[] {
	return manager.getEntries().flatMap(entry => {
		if (entry.type !== "custom" || entry.customType !== SUPERVISOR_JOB_ENTRY || !isRecord(entry.data)) return [];
		return typeof entry.data.action === "string" ? [entry.data.action] : [];
	});
}

function journalCheckpoints(manager: SessionManager): Record<string, unknown>[] {
	return manager
		.getEntries()
		.flatMap(entry =>
			entry.type === "custom" &&
			entry.customType === SUPERVISOR_JOB_ENTRY &&
			isRecord(entry.data) &&
			entry.data.action === "checkpoint" &&
			isRecord(entry.data.checkpoint)
				? [entry.data.checkpoint]
				: [],
		);
}

/** A checkpoint's transcript text, read from its blob pack when the journal line holds a ref. */
function journaledLines(manager: SessionManager, checkpoint: Record<string, unknown>): string {
	const linesRef = checkpoint.linesRef;
	if (!isRecord(linesRef)) return (checkpoint.lines as string[]).join("");
	return manager.getPackedSync(linesRef.ref as string)!.toString("utf8");
}

function messageEnd(cursor: number, text: string) {
	return { cursor, event: { type: "message_end", message: assistant(text) } };
}

function messageUpdate(cursor: number, text: string) {
	return {
		cursor,
		event: {
			type: "message_update",
			message: assistant(text),
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text, partial: assistant(text) },
		},
	};
}

describe("Supervisor checkpoint journaling", () => {
	it("keeps a cursor-only advance in memory and journals it with the next substantive checkpoint", async () => {
		const f = fixture();
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await start(f);
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "one")] });
		now += 3_000;
		await poll(f, { next_cursor: 2, events: [messageUpdate(2, "partial")] });
		expect(journalCheckpoints(f.manager)).toMatchObject([{ fromCursor: 0, cursor: 2 }]);
		const file = f.manager.getSessionFile()!;
		const durable = await f.storage.readText(file);
		for (let cursor = 3; cursor <= 5; cursor++) {
			now += 5_000;
			await poll(f, { next_cursor: cursor, events: [messageUpdate(cursor, "partial")] });
			expect(await f.storage.readText(file)).toBe(durable);
		}
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBe(4);

		f.peer.status = "done";
		await poll(f, {
			next_cursor: 7,
			stream_closed: true,
			events: [messageEnd(6, "two"), { cursor: 7, event: { type: "agent_end", messages: [] } }],
		});
		const checkpoints = journalCheckpoints(f.manager);
		expect(checkpoints).toHaveLength(2);
		// One record spans the unjournaled cursor-only window, so the journal still chains.
		expect(checkpoints[1]).toMatchObject({ fromCursor: 2, cursor: 7, status: "done", eventsComplete: true });
		await reopen(f, { crash: true });
		const restored = await f.service.getRef("sub_bridge")!.external!.readTranscript(0);
		expect(assistantTexts(restored!.text)).toEqual(["one", "two"]);
	});

	it("coalesces streamed transcript lines by time and by size", async () => {
		const f = fixture();
		const t0 = 1_800_000_000_000;
		let now = t0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await start(f);
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "one")] });
		now = t0 + 1_000;
		await poll(f, { next_cursor: 2, events: [messageEnd(2, "two")] });
		now = t0 + 2_000;
		await poll(f, { next_cursor: 3, events: [messageEnd(3, "three")] });
		now = t0 + 2_500;
		await poll(f, { next_cursor: 4, events: [messageUpdate(4, "partial")] });
		expect(journalCheckpoints(f.manager)).toHaveLength(0);
		now = t0 + 3_000;
		await poll(f, { next_cursor: 5, events: [messageEnd(5, "four")] });
		let checkpoints = journalCheckpoints(f.manager);
		expect(checkpoints).toMatchObject([{ fromCursor: 0, cursor: 5, format: 2, lines: [] }]);
		expect(checkpoints[0].linesRef).toMatchObject({ count: 4 });
		expect(assistantTexts(journaledLines(f.manager, checkpoints[0]))).toEqual(["one", "two", "three", "four"]);

		// A large page is written without waiting for the window.
		await poll(f, { next_cursor: 6, events: [messageEnd(6, "x".repeat(70_000))] });
		checkpoints = journalCheckpoints(f.manager);
		expect(checkpoints).toHaveLength(2);
		expect(checkpoints[1]).toMatchObject({ fromCursor: 5, cursor: 6 });
	});

	it("replays a crash-lagged cursor without losing or duplicating transcript messages", async () => {
		const f = fixture();
		let now = 1_800_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await start(f);
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "one")] });
		now += 3_000;
		await poll(f, { next_cursor: 2, events: [messageUpdate(2, "partial")] });
		now += 500;
		await poll(f, { next_cursor: 4, events: [messageEnd(3, "two"), messageEnd(4, "three")] });
		now += 500;
		await poll(f, { next_cursor: 5, events: [messageUpdate(5, "partial")] });
		expect(journalCheckpoints(f.manager).map(checkpoint => checkpoint.cursor)).toEqual([2]);

		await reopen(f, { crash: true });
		const controls = f.service.getRef("sub_bridge")!.external!;
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual(["one"]);
		// The backend still holds the capture: the lagging cursor re-reads what was lost.
		await poll(f, {
			next_cursor: 6,
			events: [
				messageEnd(1, "one"),
				messageUpdate(2, "partial"),
				messageEnd(3, "two"),
				messageEnd(4, "three"),
				messageUpdate(5, "partial"),
				messageEnd(6, "four"),
			],
		});
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBeLessThanOrEqual(2);
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual(["one", "two", "three", "four"]);

		// An orderly shutdown journals the in-memory cursor, so nothing is re-read.
		await poll(f, { next_cursor: 7, events: [{ cursor: 7, event: { type: "agent_end", messages: [] } }] });
		await reopen(f);
		await poll(f, {});
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBe(7);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"one",
			"two",
			"three",
			"four",
		]);
	});
});

describe("Supervisor running jobs by owner", () => {
	it("lists only the asking agent's running jobs when an owner is given", async () => {
		const f = fixture();
		await start(f);
		f.peer.nextJobId = "sub_child";
		await f.service.start(
			{ parentSessionId: f.manager.getSessionId(), parentAgentId: "Researcher", parentToolCallId: "child-spawn" },
			{ prompt: "Child work", steerable: true },
		);
		const ids = (refs: { id: string }[]) => refs.map(ref => ref.id).sort();
		expect(ids(f.service.running())).toEqual(["sub_bridge", "sub_child"]);
		expect(ids(f.service.running("Main"))).toEqual(["sub_bridge"]);
		expect(ids(f.service.running("Researcher"))).toEqual(["sub_child"]);
		expect(f.service.running("Unrelated")).toEqual([]);
	});
});

describe("owned Supervisor prompting", () => {
	it("opens the session-owned row's editor without a global page, preserves rejected drafts, and refuses a stale ended job", async () => {
		const f = fixture();
		await start(f);
		let viewer: LayerTerminal | undefined;
		let viewerModel: AgentTranscriptViewerModel | undefined;
		const runtime = createAgentHubRuntime({
			registry: f.registry,
			supervisorJobs: f.service,
			getSessionId: () => f.manager.getSessionId(),
		});
		// The host's `openTranscript`: the fullscreen transcript viewer on its own layer.
		const openTranscript = (agentId: string): void => {
			viewerModel = new AgentTranscriptViewerModel({
				transcript: agentTranscriptSource,
				agentId,
				registry: runtime.registry,
				supervisorOwned: runtime.supervisorOwned,
				terminalRows: () => 40,
				expandKeys: ["ctrl+o"],
				hubKeys: [],
				onClose: () => {},
				onHubClose: () => {},
			});
			const model = viewerModel;
			viewer = mountLayer(() => AgentTranscriptViewer({ model }), { columns: 160, rows: 40, focusKind: "editor" });
		};
		const hub = mountAgentHub({ ...runtime, openTranscript }, { columns: 160 });
		// Prompt submission settles on promise continuations; timers are fake here, so re-check per microtask turn.
		const waitForRender = async (predicate: () => boolean) => {
			for (let attempt = 0; attempt < 200 && !predicate(); attempt++) await Promise.resolve();
			expect(predicate()).toBe(true);
		};
		try {
			const roster = Bun.stripANSI(hub.render(160).join("\n"));
			expect(roster).toContain("Agents");
			expect(roster).not.toContain("Supervisor (global)");
			const jobsCallsBefore = f.peer.calls.filter(call => call.name === "jobs").length;
			hub.handleInput("3");
			// Opening the Supervisor section must not page the roster on its own.
			expect(f.peer.calls.filter(call => call.name === "jobs")).toHaveLength(jobsCallsBefore);
			hub.handleInput("\r");
			expect(viewer).toBeDefined();
			f.peer.promptResponse = new Error("RPC pipe rejected the prompt");
			viewer!.handleInput("Revise the analysis");
			viewer!.handleInput("\r");
			await waitForRender(() => viewer!.render(160).join("\n").includes("RPC pipe rejected the prompt"));
			expect(Bun.stripANSI(viewer!.render(160).join("\n"))).toContain("Revise the analysis");
			f.peer.promptResponse = undefined;
			viewer!.handleInput("\r");
			await waitForRender(() => f.peer.calls.filter(call => call.name === "prompt").length === 2);
			for (const call of f.peer.calls.filter(call => call.name === "prompt")) {
				expect(call.arguments).toEqual({
					agent_id: "sub_bridge",
					text: "Revise the analysis",
					mode: "steer",
					wait_for: "none",
					wait_seconds: 0,
					sender_session_id: f.manager.getSessionId(),
					caller_root_session_id: f.manager.getSessionId(),
					caller_session_id: f.manager.getSessionId(),
				});
			}
			expect(Bun.stripANSI(viewer!.render(160).join("\n"))).not.toContain("Revise the analysis");
			expect(f.registry.list().map(ref => ref.id)).toEqual(["sub_bridge"]);
			expect(journalActions(f.manager)).not.toContain("consumed");
			expect(f.peer.calls.some(call => call.name === "result")).toBe(false);
			expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
			// The old row still looks running, but submission refreshes the authoritative state.
			f.peer.status = "done";
			viewer!.handleInput("This must not reach the exited process");
			viewer!.handleInput("\r");
			await waitForRender(() => !f.service.capabilities("sub_bridge").steer.available);
			viewer!.handleInput("Another attempt");
			viewer!.handleInput("\r");
			expect(f.peer.calls.filter(call => call.name === "prompt")).toHaveLength(2);
			expect(f.peer.calls.some(call => call.name === "result")).toBe(false);
		} finally {
			viewer?.dispose();
			viewerModel?.dispose();
			hub.dispose();
		}
	});

	it("rejects foreign prompts without creating ownership or touching transport", async () => {
		const f = fixture();
		await f.service.restore();
		expect(f.service.capabilities("sub_foreign").steer.available).toBe(false);
		await expect(f.service.prompt("sub_foreign", "Do not adopt")).rejects.toThrow();
		for (const operation of ["status", "result", "cancel"] as const) {
			await expect(f.service.inspect("sub_foreign", operation)).rejects.toThrow(/not owned/);
		}
		expect(f.peer.calls).toEqual([{ name: "jobs", arguments: { limit: 200, offset: 0 } }]);
		expect(f.registry.list()).toEqual([]);
		expect(journalActions(f.manager)).toEqual([]);
	});

	for (const status of ["done", "error", "canceled"]) {
		it(`disables ${status} jobs even while the final transcript is still draining`, async () => {
			const f = fixture();
			await start(f);
			f.peer.status = status;
			await poll(f, {});
			expect(f.service.getRef("sub_bridge")?.status).toBe("running");
			expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
			await expect(f.service.prompt("sub_bridge", "Do not resume")).rejects.toThrow();
			expect(f.peer.calls.some(call => call.name === "prompt" || call.name === "result")).toBe(false);
		});
	}

	it("requires a connected observer and a live RPC pipe, including after restore", async () => {
		const f = fixture();
		await start(f);
		await poll(f, new Error("offline"));
		expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
		await expect(f.service.prompt("sub_bridge", "Offline")).rejects.toThrow();
		await poll(f, {});
		expect(f.service.capabilities("sub_bridge").steer.available).toBe(true);
		f.peer.metadata.steerable = false;
		await expect(f.service.prompt("sub_bridge", "Lost pipe")).rejects.toThrow();
		expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
		expect(f.peer.calls.some(call => call.name === "prompt")).toBe(false);
		await reopen(f);
		expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
		await poll(f, {});
		expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
	});

	for (const change of ["session", "endpoint", "dispose", "registry", "epoch"] as const) {
		it(`rejects queued prompts after ${change} detaches ownership`, async () => {
			const f = fixture();
			await start(f);
			const captured = f.service.getRef("sub_bridge")!.external!;
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			f.peer.onRead = () => entered.resolve();
			f.peer.blockRead = release.promise;
			const pending = f.service.prompt("sub_bridge", "Must stay with its owner");
			await entered.promise;
			if (change === "session") await f.manager.newSession();
			else if (change === "endpoint") cfgSupervisorMcpUrl.override(f.settings, "https://other.test/mcp");
			else if (change === "registry") f.registry.unregister("sub_bridge");
			else if (change === "epoch") f.context.epoch++;
			else f.service.dispose();
			release.resolve();
			await expect(pending).rejects.toThrow();
			expect(f.service.capabilities("sub_bridge").steer.available).toBe(false);
			await expect(captured.steer("Stale control")).rejects.toThrow();
			expect(f.peer.calls.some(call => call.name === "prompt" || call.name === "result")).toBe(false);
		});
	}
});

describe("Supervisor worker parity", () => {
	it("replays current partial text and tool updates, then resets without duplicating completed messages", async () => {
		const f = fixture();
		await start(f);
		const controls = f.service.getRef("sub_bridge")!.external!;
		const partial = {
			type: "message_update",
			message: assistant("partial answer"),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "partial answer",
				partial: assistant("partial answer"),
			},
		};
		const tool = { type: "tool_execution_start", toolCallId: "read-1", toolName: "read", args: { path: "src.ts" } };
		await poll(f, {
			next_cursor: 3,
			events: [
				{ cursor: 1, event: partial },
				{ cursor: 2, event: tool },
				{
					cursor: 3,
					event: {
						...tool,
						type: "tool_execution_update",
						partialResult: { content: [{ type: "text", text: "loading" }] },
					},
				},
			],
		});
		const updates: ExternalAgentViewEvent[] = [];
		const stop = controls.subscribe(update => updates.push(update));
		expect(updates[0]).toMatchObject({
			type: "reset",
			messages: [],
			events: [
				{ type: "message_start", message: assistant("partial answer") },
				partial,
				tool,
				{
					type: "tool_execution_update",
					toolCallId: "read-1",
					partialResult: { content: [{ type: "text", text: "loading" }] },
				},
			],
		});
		await poll(f, new Error("disconnected"));
		await poll(f, {
			from_cursor: 0,
			next_cursor: 1,
			reset: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("replacement") } }],
		});
		expect(updates.at(-1)).toEqual({ type: "reset", messages: [assistant("replacement")], events: [] });
		stop();
	});

	it("recovers an unfinished partial message from its replay cursor without adding it to the durable transcript twice", async () => {
		const f = fixture();
		await start(f);
		const event = {
			type: "message_update",
			message: assistant("unfinished"),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "unfinished",
				partial: assistant("unfinished"),
			},
		};
		await poll(f, { next_cursor: 9, events: [{ cursor: 9, event }] });
		await reopen(f);
		const updates: ExternalAgentViewEvent[] = [];
		const controls = f.service.getRef("sub_bridge")!.external!;
		controls.subscribe(update => updates.push(update));
		await poll(f, { next_cursor: 9, events: [{ cursor: 9, event }] });
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBe(0);
		expect(updates.at(-1)).toMatchObject({ type: "reset", messages: [], events: [{ type: "message_start" }, event] });
		await poll(f, {
			next_cursor: 10,
			events: [{ cursor: 10, event: { type: "message_end", message: assistant("finished") } }],
		});
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual(["finished"]);
	});

	it("routes follow-up and terminal continuation to their backend operations while retaining the old execution", async () => {
		const f = fixture();
		f.peer.metadata = {
			machine: "worker-host",
			session_id: "remote-session",
			model_resolved: "provider/model",
			thinking: "high",
		};
		await start(f);
		const original = f.service.getRef("sub_bridge")!;
		expect(original.displayName).toBe("ComputeRemote");
		expect(original.execution?.name).toBe("ComputeRemote");
		expect(f.peer.calls.find(call => call.name === "run")?.arguments).toMatchObject({
			title: "ComputeRemote",
			prompt: "Compute the remote result",
		});
		expect(f.peer.calls.find(call => call.name === "run")?.arguments).not.toHaveProperty("name");
		await original.external!.followUp("Then review the result");
		expect(f.peer.calls.find(call => call.name === "prompt")?.arguments.mode).toBe("follow_up");
		await expect(original.external!.resume()).rejects.toThrow(/still running/);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		expect(original.external!.capabilities.cancel.available).toBe(false);
		await expect(original.external!.cancel()).rejects.toThrow(/ended/);
		f.peer.status = "running";
		f.peer.nextJobId = "sub_continued";
		const next = await original.external!.resume("Continue with review");
		expect(next).toBe("sub_continued");
		expect(f.service.getRef(next)).toMatchObject({
			kind: "external",
			parentId: "Main",
			session: null,
			sessionFile: null,
		});
		expect(f.service.getRef("sub_bridge")).toBe(original);
		expect(assistantTexts((await original.external!.readTranscript(0))!.text)).toEqual([]);
		expect(f.peer.calls.filter(call => call.name === "run").at(-1)?.arguments).toMatchObject({
			resume_job_id: "sub_bridge",
			session_id: "remote-session",
			machine: "worker-host",
			model: "provider/model",
			thinking: "high",
			prompt: "Continue with review",
			parent_tool_call_id: "spawn-call:resume:sub_bridge",
		});
		await expect(original.external!.resume("Do not discard this text")).rejects.toThrow();
		expect(await original.external!.resume()).toBe(next);
		f.registry.unregister(next);
		await expect(original.external!.resume()).rejects.toThrow();
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(2);
	});

	it("rejects a second text submission queued behind an in-flight resume instead of discarding it", async () => {
		const f = fixture();
		f.peer.metadata = {
			machine: "worker-host",
			session_id: "remote-session",
			model_resolved: "provider/model",
			thinking: "high",
		};
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		const controls = f.service.getRef("sub_bridge")!.external!;
		f.peer.status = "running";
		f.peer.nextJobId = "sub_continued";
		const launching = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		f.peer.onRead = () => {
			if (f.peer.calls.at(-1)?.name === "run") launching.resolve();
		};
		f.peer.blockRead = release.promise;
		const first = controls.resume("First continuation");
		try {
			await Promise.race([
				launching.promise,
				first.then(() => {
					throw new Error("Resume completed before the held launch was released");
				}),
			]);
			const second = controls.resume("Second draft must remain unsent").then(
				id => ({ id }),
				(error: unknown) => ({ error }),
			);
			release.resolve();
			expect(await first).toBe("sub_continued");
			expect(await second).toEqual({ error: expect.any(Error) });
		} finally {
			release.resolve();
			f.peer.blockRead = undefined;
			f.peer.onRead = undefined;
		}
		expect(await controls.resume()).toBe("sub_continued");
		expect(f.peer.calls.filter(call => call.name === "run").map(call => call.arguments.prompt)).toEqual([
			"Compute the remote result",
			"First continuation",
		]);
		expect(f.peer.calls.some(call => call.name === "prompt")).toBe(false);
	});

	it("requires confirmed resume metadata and refuses every foreign mutation", async () => {
		const f = fixture();
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		expect(f.service.capabilities("sub_bridge").resume.available).toBe(false);
		await expect(f.service.resume("sub_bridge")).rejects.toThrow(/confirmed/);
		for (const mode of ["steer", "followUp"] as const)
			await expect(f.service.prompt("sub_foreign", "Do not adopt", mode)).rejects.toThrow(/not owned/);
		await expect(f.service.resume("sub_foreign")).rejects.toThrow(/not owned/);
		await expect(f.service.cancel("sub_foreign")).rejects.toThrow(/not owned/);
		expect(f.peer.calls.filter(call => ["run", "prompt", "cancel"].includes(call.name))).toHaveLength(1);
	});

	it("projects live active time from the authoritative backend start", async () => {
		const f = fixture();
		const started = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(started);
		f.peer.metadata.start_time = new Date(started).toISOString();
		await start(f);
		vi.spyOn(Date, "now").mockReturnValue(started + 4_000);
		await poll(f, { stream_closed: false, events: [] });
		expect(f.service.getRef("sub_bridge")?.execution?.durationMs).toBeGreaterThanOrEqual(4_000);
		expect(f.lifecycle.at(-1)?.description).toBe("Compute the remote result");
	});

	it("restores observed titles and the backend clock from a metadata-only checkpoint", async () => {
		const f = fixture();
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		await start(f);
		const original = f.service.getRef("sub_bridge")!;
		expect(original.sessionTitle).toBeUndefined();
		expect(original.execution?.startedAt).toBeUndefined();
		expect(original.execution?.durationMs).toBeUndefined();
		const startedAt = now - 120_000;
		f.peer.metadata.start_time = new Date(startedAt).toISOString();
		f.peer.metadata.session_title = "Investigate the remote queue";
		await poll(f, { events: [] });
		expect(original).toMatchObject({
			displayName: "ComputeRemote",
			sessionTitle: "Investigate the remote queue",
			execution: {
				name: "ComputeRemote",
				sessionTitle: "Investigate the remote queue",
				startedAt,
				durationMs: 120_000,
			},
		});
		now += 60_000;
		await reopen(f);
		expect(f.service.getRef("sub_bridge")).toMatchObject({
			displayName: "ComputeRemote",
			sessionTitle: "Investigate the remote queue",
			execution: { startedAt, durationMs: 180_000 },
		});
		const checkpoint = f.manager
			.getEntries()
			.find(
				entry =>
					entry.type === "custom" &&
					entry.customType === SUPERVISOR_JOB_ENTRY &&
					isRecord(entry.data) &&
					entry.data.action === "checkpoint",
			);
		expect(checkpoint && "data" in checkpoint && checkpoint.data).toMatchObject({
			checkpoint: { execution: { sessionTitle: "Investigate the remote queue", startedAt } },
		});
		f.peer.metadata.session_title = "";
		await poll(f, { events: [] });
		expect(f.service.getRef("sub_bridge")?.sessionTitle).toBeUndefined();
		await reopen(f);
		expect(f.service.getRef("sub_bridge")?.sessionTitle).toBeUndefined();
		expect(f.service.getRef("sub_bridge")?.execution?.startedAt).toBe(startedAt);
	});

	it("keeps elapsed-only polls out of the durable journal while preserving live and terminal observations", async () => {
		const f = fixture();
		const startedAt = 1_800_000_000_000;
		let now = startedAt;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		f.peer.metadata.elapsed_s = 0;
		await start(f);
		const file = f.manager.getSessionFile()!;
		const spawned = await f.storage.readText(file);
		for (let second = 1; second <= 3; second++) {
			now = startedAt + second * 1000;
			f.peer.metadata.elapsed_s = second;
			await poll(f, { events: [] });
			expect(f.service.getRef("sub_bridge")?.execution?.durationMs).toBe(second * 1000);
			expect(await f.storage.readText(file)).toBe(spawned);
		}

		f.peer.metadata.start_time = new Date(startedAt).toISOString();
		f.peer.metadata.session_title = "Observed investigation";
		f.peer.metadata.last_tool = "read";
		await poll(f, { events: [] });
		expect(journalActions(f.manager).filter(action => action === "checkpoint")).toHaveLength(1);
		const observed = await f.storage.readText(file);
		expect(observed).not.toBe(spawned);
		for (let second = 4; second <= 5; second++) {
			now = startedAt + second * 1000;
			f.peer.metadata.elapsed_s = second;
			await poll(f, { events: [] });
			expect(f.service.getRef("sub_bridge")?.execution?.durationMs).toBe(second * 1000);
			expect(await f.storage.readText(file)).toBe(observed);
		}
		f.peer.metadata.last_tool = "bash";
		await poll(f, { events: [] });
		// An intent-only change waits for the coalescing window or the next urgent checkpoint.
		expect(journalActions(f.manager).filter(action => action === "checkpoint")).toHaveLength(1);

		now = startedAt + 5_250;
		f.peer.status = "done";
		f.peer.metadata.end_time = new Date(now).toISOString();
		await poll(f, { stream_closed: false, events: [] });
		expect(journalActions(f.manager).filter(action => action === "checkpoint")).toHaveLength(2);
		const ended = await f.storage.readText(file);
		expect(f.service.getRef("sub_bridge")?.execution).toMatchObject({ startedAt, endedAt: now, durationMs: 5_250 });
		now += 300_000;
		f.peer.metadata.elapsed_s = 305;
		await poll(f, { stream_closed: false, events: [] });
		expect(await f.storage.readText(file)).toBe(ended);
		await reopen(f);
		expect(f.service.getRef("sub_bridge")).toMatchObject({
			sessionTitle: "Observed investigation",
			execution: { startedAt, endedAt: startedAt + 5_250, durationMs: 5_250, status: "done" },
		});
		expect((await poll(f, { stream_closed: false, events: [] })).progress.lastIntent).toBe("bash");
		expect(await f.storage.readText(file)).toBe(ended);
	});

	it("freezes the ended execution span while transcript and result capture are still draining", async () => {
		const f = fixture();
		let now = Date.now();
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const startedAt = now - 120_345;
		f.peer.metadata.start_time = new Date(startedAt).toISOString();
		f.peer.metadata.session_title = "Observed worker session";
		await start(f);
		f.peer.status = "done";
		f.peer.metadata.end_time = new Date(now).toISOString();
		f.peer.metadata.elapsed_s = 120;
		const progress = await poll(f, { stream_closed: false });
		expect(progress.progress.status).toBe("running");
		expect(f.service.getRef("sub_bridge")).toMatchObject({
			status: "running",
			sessionTitle: "Observed worker session",
			execution: { status: "done", startedAt, endedAt: now, durationMs: 120_345 },
			history: { metrics: { durationKind: "span" } },
		});
		now += 600_000;
		await reopen(f);
		expect(f.service.getRef("sub_bridge")).toMatchObject({
			status: "running",
			execution: { status: "done", durationMs: 120_345 },
		});
		await poll(f, { stream_closed: true });
		expect(f.service.getRef("sub_bridge")).toMatchObject({
			status: "idle",
			execution: { status: "done", durationMs: 120_345 },
		});
	});

	it("freezes confirmed terminal elapsed and leaves unavailable duration unknown", async () => {
		for (const elapsed of [undefined, 12]) {
			const completed = Promise.withResolvers<SupervisorJobCompletion>();
			const f = fixture(async completion => completed.resolve(completion));
			await start(f);
			f.peer.metadata.elapsed_s = elapsed;
			f.peer.status = "error";
			await poll(f, { stream_closed: true });
			vi.advanceTimersByTime(1000);
			const snapshot = await completed.promise;
			expect(snapshot.status).toBe("error");
			expect(snapshot.execution.durationMs).toBe(elapsed === undefined ? undefined : 12_000);
			f.peer.metadata.elapsed_s = 99_999;
			await f.service.inspect("sub_bridge", "status");
			expect(f.service.getRef("sub_bridge")?.execution?.durationMs).toBe(snapshot.execution.durationMs);
			expect(snapshot.progress.status).toBe("failed");
		}
	});

	it("retries only the acknowledgement after a live receipt succeeds, and replays genuinely unpersisted delivery on recovery", async () => {
		let deliveries = 0;
		const accepted = Promise.withResolvers<void>();
		const f = fixture(async () => {
			deliveries++;
			accepted.resolve();
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		const original = f.manager.appendCustomEntry.bind(f.manager);
		const append = vi.spyOn(f.manager, "appendCustomEntry");
		append.mockImplementation((type, data) => {
			if (type === SUPERVISOR_JOB_ENTRY && isRecord(data) && data.action === "consumed")
				throw new Error("Journal conflict remains latched");
			return original(type, data);
		});
		const timers = vi.spyOn(globalThis, "setTimeout");
		for (let attempt = 0; attempt < 3; attempt++) {
			const before = timers.mock.calls.length;
			vi.advanceTimersByTime(1000);
			await settleMicrotasksUntil(() => timers.mock.calls.slice(before).some(call => call[1] === 1000));
		}
		await accepted.promise;
		expect(deliveries).toBe(1);
		expect(journalActions(f.manager)).not.toContain("consumed");
		append.mockRestore();
		await reopen(f);
		vi.advanceTimersByTime(0);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		await f.manager.flush();
		expect(deliveries).toBe(2);
		expect(journalActions(f.manager)).toContain("consumed");
	});

	it("keeps a consumed acknowledgement pending until flush succeeds without reinjecting or appending duplicates", async () => {
		let deliveries = 0;
		let flushAttempts = 0;
		let restoreFlush = () => {};
		const accepted = Promise.withResolvers<void>();
		const f = fixture(async () => {
			deliveries++;
			const flush = f.manager.flush.bind(f.manager);
			const failure = vi.spyOn(f.manager, "flush").mockImplementation(async () => {
				if (++flushAttempts > 1) throw new Error("consumed acknowledgement not durable");
				await flush();
			});
			restoreFlush = () => failure.mockRestore();
			accepted.resolve();
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		const timers = vi.spyOn(globalThis, "setTimeout");
		for (let attempt = 0; attempt < 3; attempt++) {
			const before = timers.mock.calls.length;
			vi.advanceTimersByTime(1000);
			await settleMicrotasksUntil(() => timers.mock.calls.slice(before).some(call => call[1] === 1000));
		}
		await accepted.promise;
		expect(deliveries).toBe(1);
		expect(flushAttempts).toBeGreaterThan(2);
		expect(journalActions(f.manager).filter(action => action === "consumed")).toHaveLength(1);
		restoreFlush();
		vi.advanceTimersByTime(1000);
		await f.manager.flush();
		await f.service.inspect("sub_bridge", "status");
		expect(deliveries).toBe(1);
		expect(journalActions(f.manager).filter(action => action === "consumed")).toHaveLength(1);
	});

	it("never repeats a launch acknowledged remotely when durable linkage fails", async () => {
		const f = fixture();
		const append = f.manager.appendCustomEntry.bind(f.manager);
		const failure = vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === SUPERVISOR_JOB_ENTRY && isRecord(data) && data.action === "spawn")
				throw new Error("linkage not durable");
			return append(type, data);
		});
		await expect(start(f)).rejects.toThrow(/Do not respawn/);
		failure.mockRestore();
		await expect(start(f)).rejects.toThrow(/Do not respawn/);
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
		expect(f.registry.list()).toEqual([]);
	});

	it("fails a known journal error before launch, prompt or cancellation reaches the remote process", async () => {
		const f = fixture();
		const flush = vi.spyOn(f.manager, "flush").mockRejectedValue(new Error("journal conflict"));
		await expect(start(f)).rejects.toThrow(/journal conflict/);
		expect(f.peer.calls).toEqual([{ name: "jobs", arguments: { limit: 200, offset: 0 } }]);
		flush.mockRestore();
		await start(f);
		const broken = vi.spyOn(f.manager, "flush").mockRejectedValue(new Error("journal conflict"));
		await expect(f.service.prompt("sub_bridge", "Do not send")).rejects.toThrow(/journal conflict/);
		await expect(f.service.cancel("sub_bridge")).rejects.toThrow(/journal conflict/);
		expect(f.peer.calls.some(call => call.name === "prompt" || call.name === "cancel")).toBe(false);
		broken.mockRestore();
	});

	it("generic cancellation reaches only the caller's durably owned external worker", async () => {
		const f = fixture();
		await start(f);
		const session = { agentRegistry: f.registry, getSupervisorJobs: () => f.service } as unknown as ToolSession;
		expect((await cancelAgentRegistration(session, "Other", "sub_bridge", AGENT_KILL_LABEL)).status).toBe(
			"not_found",
		);
		expect((await cancelAgentRegistration(session, "Main", "sub_foreign", AGENT_KILL_LABEL)).status).toBe(
			"not_found",
		);
		expect(f.peer.calls.some(call => call.name === "cancel")).toBe(false);
		expect((await cancelAgentRegistration(session, "Main", "sub_bridge", AGENT_KILL_LABEL)).status).toBe("cancelled");
		expect(f.service.getRef("sub_bridge")?.execution?.status).toBe("canceled");
		expect(f.service.getRef("sub_bridge")?.session).toBeNull();
	});

	it("closes interrupted text and tools as failures and preserves their final state across recovery", async () => {
		const f = fixture();
		await start(f);
		const controls = f.service.getRef("sub_bridge")!.external!;
		const updates: ExternalAgentViewEvent[] = [];
		controls.subscribe(update => updates.push(update));
		await poll(f, {
			next_cursor: 3,
			events: [
				{
					cursor: 1,
					event: {
						type: "message_update",
						message: assistant("interrupted output"),
						assistantMessageEvent: {
							type: "text_delta",
							contentIndex: 0,
							delta: "interrupted output",
							partial: assistant("interrupted output"),
						},
					},
				},
				{
					cursor: 2,
					event: {
						type: "tool_execution_start",
						toolCallId: "read-1",
						toolName: "read",
						args: { path: "src.ts" },
					},
				},
				{
					cursor: 3,
					event: {
						type: "tool_execution_update",
						toolCallId: "read-1",
						toolName: "read",
						args: { path: "src.ts" },
						partialResult: {
							content: [{ type: "text", text: "captured prefix" }],
							details: { meta: { artifactError: "output storage unavailable" } },
						},
					},
				},
			],
		});
		f.peer.status = "error";
		f.peer.exitCode = 124;
		await poll(f, { stream_closed: true });
		expect(f.service.getRef("sub_bridge")?.execution?.status).toBe("error");
		expect(updates.filter(update => update.type === "event" && update.event.type === "agent_end")).toHaveLength(1);
		expect(controls.messages).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "assistant",
					stopReason: "error",
					content: [{ type: "text", text: "interrupted output" }],
				}),
				expect.objectContaining({ role: "toolResult", toolCallId: "read-1", isError: true }),
				expect.objectContaining({
					role: "custom",
					details: expect.objectContaining({ status: "error", exitCode: 124, truncated: false }),
				}),
			]),
		);
		expect(updates.at(-1)).toMatchObject({ type: "reset", events: [] });
		await reopen(f);
		const recovered = f.service.getRef("sub_bridge")!.external!;
		expect(assistantTexts((await recovered.readTranscript(0))!.text)).toEqual(["interrupted output"]);
		expect(recovered.messages.find(message => message.role === "toolResult")).toMatchObject({
			isError: true,
			content: expect.arrayContaining([{ type: "text", text: "captured prefix" }]),
			details: { meta: { artifactError: "output storage unavailable" } },
		});
	});

	it("owned remote-tool control uses the worker's live-pipe and persistence guards", async () => {
		const f = fixture();
		f.registry.register({
			id: "Sibling",
			displayName: "reviewer",
			sessionTitle: "Review remote ownership",
			kind: "sub",
			session: null,
			status: "idle",
		});
		await start(f);
		const tool = new RemoteTool({
			settings: f.settings,
			fetch: f.peer.fetch,
			agentRegistry: f.registry,
			getAgentId: () => "Sibling",
			getSupervisorJobs: () => f.service,
		} as unknown as ToolSession);
		expect(
			(await tool.execute("steer-1", { op: "steer", to: "sub_bridge", message: "Revise now" })).isError,
		).not.toBe(true);
		expect(f.peer.calls.filter(call => call.name === "prompt")).toHaveLength(1);
		expect(f.peer.calls.find(call => call.name === "prompt")?.arguments).toMatchObject({
			from: "Sibling",
			source: { kind: "agent", from: "Sibling", name: "reviewer", title: "Review remote ownership", route: "omp" },
		});
		expect(f.peer.calls.some(call => call.name === "steer")).toBe(false);
		const failure = vi.spyOn(f.manager, "flush").mockRejectedValue(new Error("journal conflict"));
		expect(
			(await tool.execute("steer-2", { op: "steer", to: "sub_bridge", message: "Do not deliver" })).isError,
		).toBe(true);
		expect((await tool.execute("cancel-1", { op: "cancel", to: "sub_bridge" })).isError).toBe(true);
		failure.mockRestore();
		f.peer.status = "done";
		expect((await tool.execute("steer-3", { op: "steer", to: "sub_bridge", message: "Exited pipe" })).isError).toBe(
			true,
		);
		expect(f.peer.calls.filter(call => call.name === "prompt")).toHaveLength(1);
		expect(f.peer.calls.some(call => call.name === "cancel")).toBe(false);
	});

	it("forwards Grok discovery only on explicit inclusion without changing other roster arguments", async () => {
		const f = fixture();
		const calls: Request["params"][] = [];
		const tool = new RemoteTool({
			settings: f.settings,
			fetch: async (_input, init) => {
				const { params } = JSON.parse(String(init?.body)) as Request;
				calls.push(params);
				return Response.json({ result: { content: [{ type: "text", text: '{"agents":[]}' }] } });
			},
		} as ToolSession);
		for (const includeGrok of [undefined, false, true]) {
			await tool.execute("roster", { op: "list", includeGrok });
		}
		await tool.execute("filtered-roster", { op: "list", machineFilter: "worker-host", limit: 7 });
		expect(calls).toEqual([
			{ name: "agents", arguments: {} },
			{ name: "agents", arguments: {} },
			{ name: "agents", arguments: { include_grok: true } },
			{ name: "agents", arguments: { machine: "worker-host", limit: 7 } },
		]);
	});

	it("attributes explicit unowned remote-tool steering to the caller without adopting the job", async () => {
		const f = fixture();
		const calls: Request["params"][] = [];
		const tool = new RemoteTool({
			settings: f.settings,
			getAgentId: () => "Sibling",
			fetch: async (_input, init) => {
				calls.push((JSON.parse(String(init?.body)) as Request).params);
				return Response.json({ result: { content: [{ type: "text", text: '{"delivered":true}' }] } });
			},
		} as ToolSession);
		await tool.execute("steer-unowned", { op: "steer", to: "sub_foreign", message: "Keep the original assignment" });
		expect(calls).toEqual([
			{
				name: "steer",
				arguments: {
					job_id: "sub_foreign",
					text: "Keep the original assignment",
					source: { kind: "agent", from: "Sibling" },
				},
			},
		]);
		expect(f.registry.get("sub_foreign")).toBeUndefined();
	});

	it("resolves remote spawn models here like the task tool and does not invent an observed model", async () => {
		const f = fixture();
		f.peer.metadata.model = "@default";
		const tool = new RemoteTool({
			settings: Settings.isolated({
				"supervisor.mcpUrl": "https://supervisor.test/mcp",
				modelRoles: { backend: "anthropic/claude-opus-5-5:medium" },
			}),
			fetch: f.peer.fetch,
			getSupervisorJobs: () => f.service,
			getSessionId: () => f.manager.getSessionId(),
			getAgentId: () => "Main",
		} as ToolSession);
		const result = await tool.execute("spawn-default", { op: "spawn", message: "Implement the remote task" });
		expect(result.isError).not.toBe(true);
		expect(result.details?.model).toBeUndefined();
		const launch = f.peer.calls.find(call => call.name === "run");
		expect(launch?.arguments).not.toHaveProperty("model");
		expect(f.peer.calls.some(call => call.name === "prompt")).toBe(false);
		f.peer.nextJobId = "sub_requested";
		const requested = await tool.execute("spawn-requested", {
			op: "spawn",
			message: "An explicitly selected OMP task",
			model: "@backend",
		});
		expect(requested.isError).not.toBe(true);
		expect(requested.details?.model).toBeUndefined();
		// The role resolves to its configured model and effort before the call.
		expect(f.peer.calls.filter(call => call.name === "run").at(-1)?.arguments.model).toBe(
			"anthropic/claude-opus-5-5:medium",
		);
	});

	it("continues a finished owned job as a new job when remote steering reaches it on a resumable backend", async () => {
		const f = fixture();
		// A claude-code job reports a model but no effort.
		f.peer.metadata = {
			machine: "claude-code",
			session_id: "cse_vendor",
			model_resolved: "claude-opus-5-5",
			backend: "claude-code",
		};
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		f.peer.status = "running";
		f.peer.nextJobId = "sub_continued";
		const tool = new RemoteTool({
			settings: f.settings,
			fetch: f.peer.fetch,
			getSupervisorJobs: () => f.service,
			getSessionId: () => f.manager.getSessionId(),
			getAgentId: () => "Main",
		} as ToolSession);
		const steered = await tool.execute("steer-ended", { op: "steer", to: "sub_bridge", message: "One more pass" });
		expect(steered.isError).not.toBe(true);
		expect(steered.details?.jobId).toBe("sub_continued");
		expect(f.peer.calls.filter(call => call.name === "run").at(-1)?.arguments).toMatchObject({
			prompt: "One more pass",
			session_id: "cse_vendor",
			machine: "claude-code",
			model: "claude-opus-5-5",
		});
		expect(f.peer.calls.some(call => call.name === "prompt")).toBe(false);
	});

	it("sends owned parent IRC as steering, peer IRC as aside, and explicit follow-up after the turn", async () => {
		const f = fixture();
		f.registry.register({
			id: "Main",
			displayName: "coordinator",
			sessionTitle: "Coordinate the queue",
			kind: "main",
			session: null,
			status: "idle",
		});
		await start(f);
		const ref = f.service.getRef("sub_bridge")!;
		await ref.deliverExternal!({
			id: "parent-message",
			from: "Main",
			fromPeer: { name: "coordinator", title: "Coordinate the queue", route: "omp" },
			to: ref.id,
			body: "Revise this turn",
			ts: Date.now(),
		});
		await ref.deliverExternal!({
			id: "peer-message",
			from: "Sibling",
			fromPeer: { name: "reviewer", route: "omp" },
			to: ref.id,
			body: "A non-interrupting peer note",
			ts: Date.now(),
		});
		await ref.external!.followUp("A deliberate later assignment");
		const prompts = f.peer.calls.filter(call => call.name === "prompt").map(call => call.arguments);
		expect(prompts.map(args => args.mode)).toEqual(["steer", "aside", "follow_up"]);
		expect(prompts[0]?.source).toEqual({
			kind: "agent",
			from: "Main",
			name: "coordinator",
			title: "Coordinate the queue",
			route: "omp",
		});
		expect(prompts[1]?.source).toMatchObject({ kind: "agent", from: "Sibling", name: "reviewer", route: "omp" });
		expect(prompts[2]?.source).toBeUndefined();
		expect(prompts[2]?.from).toBeUndefined();
	});

	it("keeps accepted delivery dedup within its live epoch, not across a replacement context with the same root", async () => {
		let deliveries = 0;
		const f = fixture(async () => {
			deliveries++;
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		const append = f.manager.appendCustomEntry.bind(f.manager);
		const failure = vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === SUPERVISOR_JOB_ENTRY && isRecord(data) && data.action === "consumed")
				throw new Error("unpersisted acknowledgement");
			return append(type, data);
		});
		const timers = vi.spyOn(globalThis, "setTimeout");
		let before = timers.mock.calls.length;
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => timers.mock.calls.slice(before).some(call => call[1] === 1000));
		expect(deliveries).toBe(1);
		cfgSupervisorMcpUrl.override(f.settings, "https://other.test/mcp");
		await f.service.restore();
		cfgSupervisorMcpUrl.override(f.settings, "https://supervisor.test/mcp");
		await f.service.restore();
		await f.service.inspect("sub_bridge", "status");
		before = timers.mock.calls.length;
		vi.advanceTimersByTime(0);
		await settleMicrotasksUntil(() => timers.mock.calls.slice(before).some(call => call[1] === 1000));
		expect(deliveries).toBe(1);
		f.context.epoch++;
		await f.service.restore();
		await f.service.inspect("sub_bridge", "status");
		before = timers.mock.calls.length;
		vi.advanceTimersByTime(0);
		await settleMicrotasksUntil(() => timers.mock.calls.slice(before).some(call => call[1] === 1000));
		expect(deliveries).toBe(2);
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
		failure.mockRestore();
	});

	it("does not acknowledge a new same-root context when the epoch changes after the receipt", async () => {
		const accepted = Promise.withResolvers<SupervisorJobCompletion>();
		const f = fixture(async completion => {
			f.context.epoch++;
			accepted.resolve(completion);
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		vi.advanceTimersByTime(1000);
		const old = await accepted.promise;
		expect(old.isPending()).toBe(false);
		await f.service.restore();
		await f.service.inspect("sub_bridge", "status");
		expect(journalActions(f.manager)).not.toContain("consumed");
		expect(f.service.getRef("sub_bridge")?.execution?.status).toBe("done");
	});

	it("delivers a durable terminal result and retries acknowledgement while backend availability cannot be confirmed", async () => {
		const f = fixture();
		f.peer.metadata.elapsed_s = 7;
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		let deliveries = 0;
		const delivered = Promise.withResolvers<SupervisorJobCompletion>();
		f.onComplete = async completion => {
			deliveries++;
			delivered.resolve(completion);
		};
		await reopen(f);
		const reconnect = Promise.withResolvers<void>();
		f.peer.blockRead = reconnect.promise;
		f.peer.statusError = new Error("job pruned");
		const append = f.manager.appendCustomEntry.bind(f.manager);
		let acknowledgements = 0;
		const failure = vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === SUPERVISOR_JOB_ENTRY && isRecord(data) && data.action === "consumed" && ++acknowledgements === 1)
				throw new Error("acknowledgement unavailable");
			return append(type, data);
		});
		const timers = vi.spyOn(globalThis, "setTimeout");
		const before = timers.mock.calls.length;
		vi.advanceTimersByTime(0);
		const completion = await delivered.promise;
		expect(completion.result.report).toBe("Finished remotely");
		expect(completion.execution.durationMs).toBe(7000);
		await settleMicrotasksUntil(
			() => acknowledgements === 1 && timers.mock.calls.slice(before).some(call => call[1] === 1000),
		);
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		await f.manager.flush();
		expect(deliveries).toBe(1);
		expect(acknowledgements).toBe(2);
		expect(f.service.getRef("sub_bridge")?.execution?.connection).toBe("disconnected");
		failure.mockRestore();
		reconnect.resolve();
		await expect(f.service.inspect("sub_bridge", "status")).rejects.toThrow();
	});

	for (const failingRead of ["status", "result"] as const) {
		it(`publishes a committed transcript reset before a failing terminal ${failingRead} read`, async () => {
			const f = fixture();
			await start(f);
			await poll(f, {
				next_cursor: 5,
				events: [{ cursor: 5, event: { type: "message_end", message: assistant("obsolete") } }],
			});
			const updates: ExternalAgentViewEvent[] = [];
			f.service.getRef("sub_bridge")!.external!.subscribe(update => updates.push(update));
			f.peer.status = "done";
			if (failingRead === "status") f.peer.statusError = new Error("status unavailable");
			else f.peer.resultError = new Error("result unavailable");
			await poll(f, {
				from_cursor: 0,
				next_cursor: 1,
				reset: true,
				stream_closed: true,
				events: [{ cursor: 1, event: { type: "message_end", message: assistant("replacement") } }],
			});
			expect(updates.at(-1)).toEqual({ type: "reset", messages: [assistant("replacement")], events: [] });
			await poll(f, { stream_closed: true });
			expect(updates.at(-1)).toEqual({ type: "reset", messages: [assistant("replacement")], events: [] });
		});

		it(`publishes rebuilt partial replay before a failing terminal ${failingRead} read`, async () => {
			const f = fixture();
			await start(f);
			const event = {
				type: "message_update",
				message: assistant("recovered partial"),
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "recovered partial",
					partial: assistant("recovered partial"),
				},
			};
			await poll(f, { next_cursor: 2, events: [{ cursor: 2, event }] });
			await reopen(f);
			const updates: ExternalAgentViewEvent[] = [];
			f.service.getRef("sub_bridge")!.external!.subscribe(update => updates.push(update));
			f.peer.status = "done";
			if (failingRead === "status") f.peer.statusError = new Error("status unavailable");
			else f.peer.resultError = new Error("result unavailable");
			await poll(f, { next_cursor: 2, stream_closed: true, events: [{ cursor: 2, event }] });
			expect(updates.at(-1)).toMatchObject({
				type: "reset",
				messages: [],
				events: [{ type: "message_start", message: assistant("recovered partial") }, event],
			});
		});
	}

	for (const pause of ["restore", "preflight"] as const) {
		for (const replacement of ["session", "endpoint", "epoch", "registry"] as const) {
			it(`rejects terminal resume when ${replacement} replaces its origin during ${pause}`, async () => {
				const f = fixture();
				f.peer.metadata = {
					machine: "worker-host",
					session_id: "remote-session",
					model_resolved: "provider/model",
					thinking: "high",
				};
				await start(f);
				f.peer.status = "done";
				await poll(f, { stream_closed: true });
				const controls = f.service.getRef("sub_bridge")!.external!;
				const restore = f.service.restore.bind(f.service);
				const flush = f.manager.flush.bind(f.manager);
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				let removeGate = () => {};
				if (pause === "restore") {
					const gate = vi.spyOn(f.service, "restore").mockImplementationOnce(async () => {
						await restore();
						entered.resolve();
						await release.promise;
					});
					removeGate = () => gate.mockRestore();
				} else {
					const gate = vi.spyOn(f.manager, "flush").mockImplementationOnce(async () => {
						await flush();
						entered.resolve();
						await release.promise;
					});
					removeGate = () => gate.mockRestore();
				}
				const pending = controls.resume("Continue only in the original scope");
				await entered.promise;
				if (replacement === "session") await f.manager.newSession();
				else if (replacement === "endpoint") cfgSupervisorMcpUrl.override(f.settings, "https://other.test/mcp");
				else if (replacement === "epoch") f.context.epoch++;
				else f.registry.unregister("sub_bridge");
				await restore();
				release.resolve();
				await expect(pending).rejects.toThrow();
				removeGate();
				await expect(controls.resume("The captured control is stale")).rejects.toThrow();
				expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(1);
			});
		}
	}
});

function callsNamed(f: Fixture, name: string): Request["params"][] {
	return f.peer.calls.filter(call => call.name === name);
}

describe("Supervisor capture acknowledgement", () => {
	it("flushes the terminal result before ack_capture and restores without rereading events", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		f.peer.status = "done";
		f.peer.onRead = () => {
			if (f.peer.calls.at(-1)?.name !== "ack_capture") return;
			expect(journalActions(f.manager)).toContain("result");
			expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		};
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("kept") } }],
		});
		f.peer.onRead = undefined;
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
		expect(callsNamed(f, "ack_capture")[0]?.arguments).toMatchObject({
			job_id: "sub_bridge",
			session_id: "remote-session",
			parent_agent_id: "Main",
			parent_tool_call_id: "spawn-call",
		});
		expect(journalActions(f.manager)).toContain("capture_acknowledged");
		const eventsBefore = callsNamed(f, "events").length;
		await reopen(f);
		vi.advanceTimersByTime(0);
		await settleMicrotasksUntil(() => f.service.getRef("sub_bridge")?.status === "idle");
		vi.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(callsNamed(f, "events")).toHaveLength(eventsBefore);
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"kept",
		]);
	});

	it("retries a failed capture acknowledgement on the bounded backoff without a marker", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = new Error("ack unavailable");
		await start(f);
		f.peer.status = "done";
		const timers = vi.spyOn(globalThis, "setTimeout");
		await pollNow(f, { stream_closed: true });
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
		expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		const firstRetryTimerCount = timers.mock.calls.length;
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => callsNamed(f, "ack_capture").length === 2);
		await settleMicrotasksUntil(() => timers.mock.calls.slice(firstRetryTimerCount).some(call => call[1] === 2000));
		const secondRetryTimerCount = timers.mock.calls.length;
		await vi.advanceTimersByTime(2000);
		await settleMicrotasksUntil(() => timers.mock.calls.length > secondRetryTimerCount);
		await settleMicrotasksUntil(() => callsNamed(f, "ack_capture").length === 3);
	});

	it("rejects a receipt that does not echo the capture identity and retries", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = { job_id: "other", capture_acknowledged: false };
		await start(f);
		f.peer.status = "done";
		await pollNow(f, { stream_closed: true });
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
		expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		f.peer.ackResponse = {};
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("capture_acknowledged"));
		expect(callsNamed(f, "ack_capture")).toHaveLength(2);
	});

	it("does not acknowledge an incomplete capture or a capture error", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		await poll(f, { stream_closed: false, events: [] });
		expect(callsNamed(f, "ack_capture")).toHaveLength(0);
		f.peer.status = "error";
		await poll(f, { stream_closed: true, capture_error: "events truncated" });
		expect(callsNamed(f, "ack_capture")).toHaveLength(0);
		expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		expect(f.service.getRef("sub_bridge")?.execution?.connection).toBe("connected");
	});

	it("repeats ack with the same identity when the marker fails to persist, then stops", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		f.peer.status = "done";
		const append = f.manager.appendCustomEntry.bind(f.manager);
		const failure = vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((type, data) => {
			if (type === SUPERVISOR_JOB_ENTRY && isRecord(data) && data.action === "capture_acknowledged") {
				failure.mockRestore();
				throw new Error("ack journal failed");
			}
			return append(type, data);
		});
		await poll(f, { stream_closed: true });
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
		expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		failure.mockRestore();
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("capture_acknowledged"));
		expect(callsNamed(f, "ack_capture")).toHaveLength(2);
		expect(callsNamed(f, "ack_capture")[0]?.arguments).toEqual(callsNamed(f, "ack_capture")[1]?.arguments);
		vi.advanceTimersByTime(60_000);
		await Promise.resolve();
		expect(callsNamed(f, "ack_capture")).toHaveLength(2);
	});

	it("re-fetches an unmarked terminal capture and does not invent a transcript when that log is gone", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = new Error("ack unavailable");
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("kept") } }],
		});
		expect(journalActions(f.manager)).not.toContain("capture_acknowledged");
		const eventsBefore = callsNamed(f, "events").length;
		await reopen(f);
		await poll(f, new Error("capture missing"));
		expect(callsNamed(f, "events").length).toBeGreaterThan(eventsBefore);
		expect(f.service.getRef("sub_bridge")?.execution?.connection).toBe("disconnected");
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"kept",
		]);
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);
	});

	it("backs off, then settles a finished capture whose log is gone without re-reading it after a restart", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = new Error("ack unavailable");
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("kept") } }],
		});
		await reopen(f);
		const gone = () =>
			new Error(
				"RPC log unavailable: open /home/user/.omp/supervisor/logs/sub_bridge.log: no such file or directory",
			);
		await poll(f, gone());
		await poll(f, gone());
		const eventsAfterSecond = callsNamed(f, "events").length;
		// After two failures in a row the next read waits two intervals, not one.
		f.peer.pages.push(gone());
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => true);
		expect(callsNamed(f, "events")).toHaveLength(eventsAfterSecond);
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() =>
			journalCheckpoints(f.manager).some(checkpoint => checkpoint.captureLost === true),
		);
		const settledEvents = callsNamed(f, "events").length;
		vi.advanceTimersByTime(60 * 60_000);
		await settleMicrotasksUntil(() => true);
		expect(callsNamed(f, "events")).toHaveLength(settledEvents);
		expect(callsNamed(f, "ack_capture")).toHaveLength(1);

		const states = journalActions(f.manager).filter(action => action === "state").length;
		const statusReads = callsNamed(f, "status").length;
		await reopen(f);
		vi.advanceTimersByTime(60 * 60_000);
		await settleMicrotasksUntil(() => callsNamed(f, "status").length > statusReads);
		await settleMicrotasksUntil(() => f.service.getRef("sub_bridge")?.execution?.connection === "connected");
		expect(callsNamed(f, "events")).toHaveLength(settledEvents);
		// The status read after the restart returns the journaled status again: no new row.
		expect(journalActions(f.manager).filter(action => action === "state")).toHaveLength(states);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"kept",
		]);
	});

	it("keeps reading a capture when a single log-gone answer follows other failures", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = new Error("ack unavailable");
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("kept") } }],
		});
		await reopen(f);
		const failAfter = async (error: Error, ms: number) => {
			f.peer.pages.push(error);
			const next = Promise.withResolvers<void>();
			const stop = f.bus.on(TASK_SUBAGENT_PROGRESS_CHANNEL, () => {
				stop();
				next.resolve();
			});
			vi.advanceTimersByTime(ms);
			await next.promise;
		};
		await failAfter(new Error("offline"), 1000);
		await failAfter(new Error("offline"), 1000);
		await failAfter(new Error("RPC log unavailable: open /logs/sub_bridge.log: no such file or directory"), 2000);
		const events = callsNamed(f, "events").length;
		f.peer.pages.push({ next_cursor: 1, stream_closed: true });
		vi.advanceTimersByTime(4000);
		await settleMicrotasksUntil(() => callsNamed(f, "events").length > events);
		expect(journalCheckpoints(f.manager).some(checkpoint => checkpoint.captureLost === true)).toBe(false);
	});

	it("keeps transcript byte offsets when a journaled segment cannot be read", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 2,
			stream_closed: true,
			events: [
				{ cursor: 1, event: { type: "message_end", message: assistant("first") } },
				{ cursor: 2, event: { type: "message_end", message: assistant("second") } },
			],
		});
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("capture_acknowledged"));
		const linesRef = journalCheckpoints(f.manager).find(checkpoint => isRecord(checkpoint.linesRef))!.linesRef;
		const ref = isRecord(linesRef) && typeof linesRef.ref === "string" ? linesRef.ref : "";
		fs.rmSync(blobPackPath(getBlobsDir(), parseBlobPackRef(ref)!.pack));
		await reopen(f);
		const page = (await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!;
		expect(page.text).toContain("journaled transcript lines are unavailable");
		expect(Buffer.byteLength(page.text)).toBe(page.newSize);
	});

	it("restores packed transcript segments only when the transcript is first inspected", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 2,
			stream_closed: true,
			events: [
				{ cursor: 1, event: { type: "message_end", message: assistant("first") } },
				{ cursor: 2, event: { type: "message_end", message: assistant("second") } },
			],
		});
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("capture_acknowledged"));
		const reads = vi.spyOn(SessionManager.prototype, "getPackedSync");
		try {
			await reopen(f);
			expect(reads).not.toHaveBeenCalled();
			const external = f.service.getRef("sub_bridge")!.external!;
			const texts = external.messages.flatMap(message =>
				message.role === "assistant"
					? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
					: [],
			);
			expect(texts).toEqual(["first", "second"]);
			expect(reads).toHaveBeenCalled();
		} finally {
			reads.mockRestore();
		}
	});

	it("restores a journal whose checkpoints still hold their lines inline", async () => {
		const f = fixture();
		f.peer.metadata.session_id = "remote-session";
		f.peer.ackResponse = {};
		await start(f);
		f.peer.status = "done";
		await poll(f, {
			next_cursor: 1,
			stream_closed: true,
			events: [{ cursor: 1, event: { type: "message_end", message: assistant("inline") } }],
		});
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("capture_acknowledged"));
		await f.manager.flush();
		const sessionFile = f.manager.getSessionFile()!;
		const legacy = (await f.storage.readText(sessionFile)).split("\n").map(line => {
			if (!line.includes('"linesRef"')) return line;
			const entry = JSON.parse(line);
			const { format: _format, linesRef, ...checkpoint } = entry.data.checkpoint;
			checkpoint.lines = f.manager
				.getPackedSync(linesRef.ref)!
				.toString("utf8")
				.split(/(?<=\n)/);
			entry.data.checkpoint = checkpoint;
			return JSON.stringify(entry);
		});
		expect(legacy.join("\n")).not.toContain("blobpack:");
		f.service.dispose();
		await f.manager.close();
		managers.delete(f.manager);
		await f.storage.writeText(sessionFile, legacy.join("\n"));
		f.manager = await SessionManager.open(sessionFile, "/sessions", f.storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		managers.add(f.manager);
		f.service = bindService(f);
		await f.service.restore();
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"inline",
		]);
	});

	it("keeps steer and follow-up available while a running capture is not acknowledged", async () => {
		const f = fixture();
		f.peer.ackResponse = new Error("must not ack a running capture");
		await start(f);
		await poll(f, { stream_closed: false, events: [] });
		await f.service.prompt("sub_bridge", "steer now", "steer");
		await f.service.prompt("sub_bridge", "follow later", "followUp");
		expect(f.peer.calls.filter(call => call.name === "prompt").map(call => call.arguments.mode)).toEqual([
			"steer",
			"follow_up",
		]);
		expect(callsNamed(f, "ack_capture")).toHaveLength(0);
	});
});

function delta(messageId: string, assistantMessageEvent: Record<string, unknown>) {
	return { type: "message_update", messageId, message: { role: "assistant" }, assistantMessageEvent };
}

describe("Supervisor delta message updates", () => {
	it("reconstructs cumulative text from compact deltas and keeps the original delta", async () => {
		const f = fixture();
		await start(f);
		const controls = f.service.getRef("sub_bridge")!.external!;
		const updates: ExternalAgentViewEvent[] = [];
		const stop = controls.subscribe(update => updates.push(update));
		await poll(f, {
			next_cursor: 2,
			events: [
				{ cursor: 1, event: delta("msg-1", { type: "text_delta", contentIndex: 0, delta: "Hel" }) },
				{ cursor: 2, event: delta("msg-1", { type: "text_delta", contentIndex: 0, delta: "lo" }) },
			],
		});
		const streamed = updates.filter(update => update.type === "event");
		expect(streamed.map(update => update.type === "event" && update.event)).toMatchObject([
			{
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "Hel", partial: { content: [{ text: "Hel" }] } },
				message: { content: [{ text: "Hel" }] },
			},
			{
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "lo", partial: { content: [{ text: "Hello" }] } },
				message: { content: [{ text: "Hello" }] },
			},
		]);
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual([]);
		const finished = assistant("Hello");
		await poll(f, {
			next_cursor: 4,
			events: [
				{ cursor: 3, event: { type: "message_end", messageId: "msg-1", message: finished } },
				{ cursor: 4, event: { type: "agent_end", messages: [finished] } },
			],
		});
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual(["Hello"]);
		expect(updates.at(-1)).toMatchObject({ type: "event", event: { type: "agent_end" } });
		stop();
	});

	it("updates recent output from reconstructed delta text, not the role-only frame", async () => {
		const f = fixture();
		await start(f);
		const progress = await poll(f, {
			next_cursor: 2,
			events: [
				{ cursor: 1, event: delta("msg-out", { type: "text_delta", contentIndex: 0, delta: "Hello " }) },
				{ cursor: 2, event: delta("msg-out", { type: "text_delta", contentIndex: 0, delta: "world" }) },
			],
		});
		expect(progress.progress.recentOutput).toEqual(["Hello world"]);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([]);
	});

	it("assembles text, thinking, and image blocks and exposes raw tool-call JSON", async () => {
		const f = fixture();
		await start(f);
		const controls = f.service.getRef("sub_bridge")!.external!;
		const updates: ExternalAgentViewEvent[] = [];
		const stop = controls.subscribe(update => updates.push(update));
		const tool: ToolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src.ts" } };
		await poll(f, {
			next_cursor: 8,
			events: [
				{ cursor: 1, event: delta("msg-2", { type: "text_delta", contentIndex: 0, delta: "See" }) },
				{ cursor: 2, event: delta("msg-2", { type: "thinking_delta", contentIndex: 1, delta: "hmm" }) },
				{
					cursor: 3,
					event: delta("msg-2", {
						type: "image_end",
						contentIndex: 2,
						content: { type: "image", data: "aW1n", mimeType: "image/png" },
					}),
				},
				{ cursor: 4, event: delta("msg-2", { type: "toolcall_start", contentIndex: 3 }) },
				{ cursor: 5, event: delta("msg-2", { type: "toolcall_delta", contentIndex: 3, delta: '{"path":' }) },
				{ cursor: 6, event: delta("msg-2", { type: "toolcall_delta", contentIndex: 3, delta: '"src.ts"}' }) },
				{ cursor: 7, event: delta("msg-2", { type: "toolcall_end", contentIndex: 3, toolCall: tool }) },
				{ cursor: 8, event: delta("msg-2", { type: "text_end", contentIndex: 0, content: "Seen" }) },
			],
		});
		const events = updates.flatMap(update => (update.type === "event" ? [update.event] : []));
		const partial = events[5];
		expect(partial).toMatchObject({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", delta: '"src.ts"}' },
		});
		if (partial?.type !== "message_update" || partial.message.role !== "assistant")
			throw new Error("missing tool delta");
		const streaming = partial.message.content[3];
		expect(streaming).toMatchObject({ type: "toolCall", arguments: { path: "src.ts" } });
		expect(getStreamingPartialJson(streaming)).toBe('{"path":"src.ts"}');
		const ended = events[6];
		if (
			ended?.type !== "message_update" ||
			ended.assistantMessageEvent.type !== "toolcall_end" ||
			ended.message.role !== "assistant"
		)
			throw new Error("missing tool end");
		expect(getStreamingPartialJson(ended.assistantMessageEvent.toolCall)).toBeUndefined();
		expect(ended.message.content[3]).toMatchObject({ id: "call-1", name: "read", arguments: { path: "src.ts" } });
		expect(events[7]).toMatchObject({
			message: {
				content: [
					{ type: "text", text: "Seen" },
					{ type: "thinking", thinking: "hmm" },
					{ type: "image", data: "aW1n" },
					{ type: "toolCall", id: "call-1" },
				],
			},
		});
		expect(assistantTexts((await controls.readTranscript(0))!.text)).toEqual([]);
		stop();
	});

	it("keeps full snapshots and replays one delta page exactly once after reconnect", async () => {
		const f = fixture();
		await start(f);
		const full = {
			type: "message_update",
			message: assistant("legacy"),
			assistantMessageEvent: {
				type: "text_delta",
				contentIndex: 0,
				delta: "legacy",
				partial: assistant("legacy"),
			},
		};
		await poll(f, {
			next_cursor: 2,
			events: [
				{ cursor: 1, event: full },
				{ cursor: 2, event: { type: "message_end", message: assistant("legacy") } },
			],
		});
		const controls = f.service.getRef("sub_bridge")!.external!;
		const before: ExternalAgentViewEvent[] = [];
		controls.subscribe(update => before.push(update));
		expect(before[0]).toMatchObject({
			type: "reset",
			messages: [assistant("legacy")],
			events: [],
		});
		await poll(f, {
			next_cursor: 4,
			events: [
				{ cursor: 3, event: delta("msg-3", { type: "start" }) },
				{ cursor: 4, event: delta("msg-3", { type: "text_delta", contentIndex: 0, delta: "Hel" }) },
			],
		});
		await reopen(f);
		const after: ExternalAgentViewEvent[] = [];
		f.service.getRef("sub_bridge")!.external!.subscribe(update => after.push(update));
		await poll(f, {
			next_cursor: 4,
			events: [
				{ cursor: 3, event: delta("msg-3", { type: "start" }) },
				{ cursor: 4, event: delta("msg-3", { type: "text_delta", contentIndex: 0, delta: "Hel" }) },
			],
		});
		expect(f.peer.calls.filter(call => call.name === "events").at(-1)?.arguments.after).toBe(0);
		const snapshot = after.at(-1);
		expect(snapshot).toMatchObject({ type: "reset", messages: [assistant("legacy")] });
		if (snapshot?.type !== "reset") throw new Error("missing replay snapshot");
		const texts = snapshot.events.flatMap(event =>
			event.type === "message_update" && event.message.role === "assistant"
				? event.message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);
		expect(texts).toEqual(["Hel"]);
		expect(assistantTexts((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text)).toEqual([
			"legacy",
		]);
	});

	it("continues a delta after reconnect without storing the partial message", async () => {
		const f = fixture();
		await start(f);
		await poll(f, {
			next_cursor: 1,
			events: [{ cursor: 1, event: delta("msg-4", { type: "text_delta", contentIndex: 0, delta: "Hel" }) }],
		});
		await reopen(f);
		await poll(f, {
			next_cursor: 1,
			events: [{ cursor: 1, event: delta("msg-4", { type: "text_delta", contentIndex: 0, delta: "Hel" }) }],
		});
		const updates: ExternalAgentViewEvent[] = [];
		f.service.getRef("sub_bridge")!.external!.subscribe(update => updates.push(update));
		await poll(f, {
			next_cursor: 2,
			events: [{ cursor: 2, event: delta("msg-4", { type: "text_delta", contentIndex: 0, delta: "lo" }) }],
		});
		const streamed = updates.filter(update => update.type === "event");
		expect(streamed.at(-1)).toMatchObject({
			type: "event",
			event: { message: { content: [{ text: "Hello" }] } },
		});
		const transcript = (await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text;
		expect(transcript).not.toContain("text_delta");
		expect(assistantTexts(transcript)).toEqual([]);
	});
});

describe("Supervisor journal ordering and handoff", () => {
	it("journals a pending checkpoint before an out-of-band state record, keeping the live order on restore", async () => {
		const f = fixture();
		vi.spyOn(Date, "now").mockImplementation(() => 1_800_000_000_000);
		await start(f);
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "one")] });
		expect(journalCheckpoints(f.manager)).toHaveLength(0);
		f.peer.metadata.capture_error = "EIO while writing remote stdout";
		await f.service.inspect("sub_bridge", "status");
		expect(journalActions(f.manager)).toEqual(["spawn", "checkpoint", "state"]);
		const live = (await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text;
		await reopen(f);
		expect((await f.service.getRef("sub_bridge")!.external!.readTranscript(0))!.text).toBe(live);
	});

	it("does not redeliver a result handed to the spawning subagent when the root restarts", async () => {
		const handedOff = Promise.withResolvers<void>();
		const releaseReceipt = Promise.withResolvers<void>();
		let deliveries = 0;
		const f = fixture(async completion => {
			deliveries++;
			await f.service.recordOwnerDelivery(completion.link.jobId);
			handedOff.resolve();
			await releaseReceipt.promise;
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		vi.advanceTimersByTime(1000);
		await handedOff.promise;
		expect(journalActions(f.manager)).toContain("delivered");
		await reopen(f, { crash: true });
		vi.advanceTimersByTime(1000);
		for (let step = 0; step < 200; step++) await Promise.resolve();
		expect(deliveries).toBe(1);
		releaseReceipt.resolve();
	});

	it("redelivers exactly once when a rejected handoff is followed by a crash before root injection", async () => {
		let handoffs = 0;
		const f = fixture(async completion => {
			handoffs++;
			// The subagent's run ended before it took the result: the root revokes the handoff.
			await f.service.recordOwnerDelivery(completion.link.jobId);
			await f.service.revokeOwnerDelivery(completion.link.jobId);
			throw new Error("Supervisor completion owner is not running");
		});
		await start(f);
		f.peer.status = "done";
		await poll(f, { stream_closed: true });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("undelivered"));
		expect(handoffs).toBe(1);
		expect(journalActions(f.manager).filter(action => action.endsWith("delivered"))).toEqual([
			"delivered",
			"undelivered",
		]);

		// Crash before the retry reaches the root queue.
		let deliveries = 0;
		f.onComplete = async () => {
			deliveries++;
		};
		await reopen(f, { crash: true });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries === 1);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		for (let tick = 0; tick < 5; tick++) {
			vi.advanceTimersByTime(1000);
			for (let step = 0; step < 50; step++) await Promise.resolve();
		}
		expect(deliveries).toBe(1);
		expect(handoffs).toBe(1);
	});

	it("asks the Supervisor for the full report on owned and unowned result reads", async () => {
		const f = fixture();
		await start(f);
		await f.service.inspect("sub_bridge", "result");
		expect(f.peer.calls.filter(call => call.name === "result").at(-1)?.arguments).toEqual({
			job_id: "sub_bridge",
			max_chars: 8000,
		});
		const calls: Request["params"][] = [];
		const tool = new RemoteTool({
			settings: f.settings,
			getAgentId: () => "Sibling",
			fetch: async (_input, init) => {
				calls.push((JSON.parse(String(init?.body)) as Request).params);
				return Response.json({
					result: { content: [{ type: "text", text: '{"job_id":"sub_foreign","status":"done","report":"r"}' }] },
				});
			},
		} as ToolSession);
		await tool.execute("result-unowned", { op: "result", to: "sub_foreign" });
		expect(calls).toEqual([{ name: "result", arguments: { job_id: "sub_foreign", max_chars: 8000 } }]);
	});
});

describe("Supervisor linked-job adoption", () => {
	it("adopts a job another process linked to this root as an observe-only roster child", async () => {
		let deliveries = 0;
		const f = fixture(async () => {
			deliveries++;
		});
		await f.service.restore();
		const root = f.manager.getSessionId();
		const startTime = new Date().toISOString();
		f.peer.metadata = {
			machine: "worker1",
			session_id: "remote-session",
			// A workload dispatches as its own session under this root: it consumes the result.
			parent_session_id: "workload-session",
			root_session_id: root,
			parent_agent_id: "Main",
			parent_tool_call_id: "workload:run1:review_1-1",
			title: "Review11",
			steerable: true,
			start_time: startTime,
		};
		f.peer.jobs = [
			{ job_id: "sub_foreign", status: "running", root_session_id: "another-root", start_time: startTime },
			{
				job_id: "sub_linked",
				status: "running",
				root_session_id: root,
				parent_session_id: "workload-session",
				start_time: startTime,
			},
		];

		// One roster scan per attach; an unarmed session never polls again on its own.
		vi.advanceTimersByTime(60_000);
		await Promise.resolve();
		expect(callsNamed(f, "jobs")).toHaveLength(1);

		f.service.armAdoption();
		vi.advanceTimersByTime(10_000);
		await settleMicrotasksUntil(() => f.registry.get("sub_linked") !== undefined);
		expect(f.registry.get("sub_linked")).toMatchObject({
			kind: "external",
			parentId: "Main",
			parentSessionId: "workload-session",
			rootSessionId: root,
			displayName: "Review11",
		});
		expect(f.service.isAdopted("sub_linked")).toBe(true);
		expect(f.registry.get("sub_foreign")).toBeUndefined();
		expect(callsNamed(f, "status").map(call => call.arguments.job_id)).toEqual(["sub_linked"]);
		// A running linked round keeps the owner's `wait` from reporting nothing to wait for.
		expect(f.service.running("Main").map(ref => ref.id)).toEqual(["sub_linked"]);

		f.peer.status = "done";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "review done")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		// Observed and journaled, but the dispatching process owns the result and the capture.
		expect(deliveries).toBe(0);
		expect(callsNamed(f, "ack_capture")).toHaveLength(0);
		expect(f.service.ended("Main")).toEqual([]);
		expect(assistantTexts((await f.service.getRef("sub_linked")!.external!.readTranscript(0))!.text)).toEqual([
			"review done",
		]);

		await reopen(f);
		expect(f.service.isAdopted("sub_linked")).toBe(true);
		vi.advanceTimersByTime(1000);
		await Promise.resolve();
		expect(deliveries).toBe(0);
		expect(callsNamed(f, "run")).toHaveLength(0);
	});

	it("discovers an externally launched linked job on restore without a launch signal", async () => {
		const f = fixture();
		const root = f.manager.getSessionId();
		const startTime = new Date().toISOString();
		f.peer.metadata = {
			machine: "worker1",
			session_id: "remote-session",
			parent_session_id: "workload-session",
			root_session_id: root,
			parent_agent_id: "Main",
			parent_tool_call_id: "external:call",
			title: "ExternalRun",
			steerable: true,
			start_time: startTime,
		};
		f.peer.jobs = [
			{
				job_id: "sub_linked",
				status: "running",
				root_session_id: root,
				parent_session_id: "workload-session",
				start_time: startTime,
			},
		];
		await f.service.restore();
		await settleMicrotasksUntil(() => f.registry.get("sub_linked") !== undefined);
		expect(f.peer.calls.map(call => call.name)).toEqual(["jobs", "status"]);
		expect(f.service.isAdopted("sub_linked")).toBe(true);
		expect(f.service.running("Main").map(ref => ref.id)).toEqual(["sub_linked"]);

		// A live adopted child keeps discovery armed after the scan that found it.
		f.peer.jobs = [{ job_id: "sub_later", status: "running", root_session_id: root, start_time: startTime }];
		for (let attempt = 0; attempt < 5 && callsNamed(f, "jobs").length < 2; attempt++) {
			vi.advanceTimersByTime(10_000);
			for (let step = 0; step < 50; step++) await Promise.resolve();
		}
		expect(callsNamed(f, "jobs").length).toBeGreaterThanOrEqual(2);
	});

	it("owns a job dispatched directly from this session even when its tool call is not one of ours", async () => {
		// A direct Supervisor `run` from this session's shell (not the `remote` tool) names this session
		// as parent with a free-form tool call id. Recording it observe-only swallowed its result.
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		const root = f.manager.getSessionId();
		const startTime = new Date().toISOString();
		f.peer.metadata = {
			machine: "worker1",
			session_id: "remote-session",
			parent_session_id: root,
			root_session_id: root,
			parent_agent_id: "Main",
			parent_tool_call_id: "refixes-fable-resume",
			title: "RefixesFable",
			steerable: true,
			start_time: startTime,
		};
		f.peer.jobs = [{ job_id: "sub_direct", status: "running", root_session_id: root, start_time: startTime }];
		await f.service.restore();
		await settleMicrotasksUntil(() => f.registry.get("sub_direct") !== undefined);
		expect(f.service.isAdopted("sub_direct")).toBe(false);
		// The HUD lists it as a live detached subagent of this session.
		expect(f.lifecycle.find(frame => frame.id === "sub_direct")).toMatchObject({ status: "started", detached: true });

		f.peer.ackResponse = {};
		f.peer.status = "done";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "direct output")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries.length === 1);
		expect(deliveries[0]).toMatchObject({ link: { jobId: "sub_direct", rootSessionId: root }, status: "done" });
		expect(f.lifecycle.filter(frame => frame.id === "sub_direct").map(frame => frame.status)).toEqual([
			"started",
			"completed",
		]);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		expect(f.service.ended("Main").map(job => job.jobId)).toEqual(["sub_direct"]);
	});

	it("keeps a job's provider_policy termination across a reopen, for the spawn backstop", async () => {
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		await start(f);
		f.peer.ackResponse = {};
		f.peer.metadata = { ...f.peer.metadata, session_id: "remote-session", termination_reason: "provider_policy" };
		f.peer.status = "error";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "denied")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		expect(deliveries[0]?.result).toMatchObject({ termination_reason: "provider_policy" });
		expect(f.service.ended("Main")).toEqual([
			expect.objectContaining({ jobId: "sub_bridge", status: "error", terminationReason: "provider_policy" }),
		]);

		await reopen(f);
		expect(f.service.ended("Main")).toEqual([
			expect.objectContaining({ jobId: "sub_bridge", terminationReason: "provider_policy" }),
		]);
	});

	it("takes over a still-running direct dispatch an older journal recorded observe-only", async () => {
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		await start(f);
		// Rewrite the durable spawn record the way the earlier adoption rule journaled a direct dispatch.
		const root = f.manager.getSessionId();
		await f.manager.flush();
		const sessionFile = f.manager.getSessionFile()!;
		const lines = (await f.storage.readText(sessionFile)).split("\n").map(line => {
			if (!line.includes(`"customType":"${SUPERVISOR_JOB_ENTRY}"`) || !line.includes('"action":"spawn"'))
				return line;
			const entry = JSON.parse(line) as { data: { link: Record<string, unknown> } };
			expect(entry.data.link.parentSessionId).toBe(root);
			entry.data.link.adopted = true;
			return JSON.stringify(entry);
		});
		f.service.dispose();
		await f.manager.close();
		await f.storage.writeText(sessionFile, lines.join("\n"));
		managers.delete(f.manager);
		f.manager = await SessionManager.open(sessionFile, "/sessions", f.storage, {
			initialCwd: "/cwd",
			suppressBreadcrumb: true,
		});
		managers.add(f.manager);
		f.service = bindService(f);
		await f.service.restore();
		expect(f.service.isAdopted("sub_bridge")).toBe(false);
		f.peer.status = "done";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "late output")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries.length === 1);
		expect(deliveries[0].link.jobId).toBe("sub_bridge");
	});

	it("keeps observing and delivers a running job into the session a rewind or branch continues in", async () => {
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		f.peer.metadata = { ...f.peer.metadata, session_id: "child-session" };
		await start(f);
		const original = f.manager.getSessionId();
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "partial")] });
		await f.manager.flush();
		f.manager.createBranchedSession(f.manager.getLeafId()!);
		const branched = f.manager.getSessionId();
		expect(branched).not.toBe(original);
		f.lifecycle.length = 0;
		await f.service.restore();
		// The branch's roster shows the job it inherited, still running.
		expect(f.service.getRef("sub_bridge")).toBeDefined();
		expect(f.service.running("Main").map(ref => ref.id)).toEqual(["sub_bridge"]);
		expect(f.lifecycle.find(frame => frame.id === "sub_bridge")).toMatchObject({ status: "started" });

		f.peer.ackResponse = {};
		f.peer.status = "done";
		await pollNow(f, { next_cursor: 2, stream_closed: true, events: [messageEnd(2, "final")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries.length === 1);
		expect(deliveries[0].link).toMatchObject({ jobId: "sub_bridge", rootSessionId: branched });
		// The Supervisor still records the original root; capture release proves that identity.
		await settleMicrotasksUntil(() => callsNamed(f, "ack_capture").length === 1);
		expect(callsNamed(f, "ack_capture")[0]!.arguments.root_session_id).toBe(original);
	});

	it("owns an externally launched job that claims a tool call of this session and delivers its result", async () => {
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		// The durable tool call the external run claims as its parent_tool_call_id.
		f.manager.appendMessage({
			role: "toolResult",
			toolCallId: "call_external_spawn",
			toolName: "remote",
			content: [{ type: "text", text: "spawned" }],
			isError: false,
			timestamp: Date.now(),
		});
		const root = f.manager.getSessionId();
		const startTime = new Date().toISOString();
		f.peer.metadata = {
			machine: "worker1",
			session_id: "remote-session",
			parent_session_id: root,
			root_session_id: root,
			parent_agent_id: "Main",
			parent_tool_call_id: "call_external_spawn",
			title: "ClaimedRun",
			steerable: true,
			start_time: startTime,
		};
		f.peer.jobs = [
			{
				job_id: "sub_claimed",
				status: "running",
				root_session_id: root,
				parent_session_id: root,
				start_time: startTime,
			},
		];
		await f.service.restore();
		await settleMicrotasksUntil(() => f.registry.get("sub_claimed") !== undefined);
		// Claimed ownership, not observe-only adoption: its completion wakes this session.
		expect(f.service.isAdopted("sub_claimed")).toBe(false);
		expect(f.service.running("Main").map(ref => ref.id)).toEqual(["sub_claimed"]);

		f.peer.ackResponse = {};
		f.peer.status = "done";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "claimed output")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries.length === 1);
		expect(deliveries[0].link.jobId).toBe("sub_claimed");
		expect(deliveries[0].link.adopted).toBeUndefined();
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		expect(f.service.ended("Main").map(job => job.jobId)).toEqual(["sub_claimed"]);
	});

	it("adopts a secondary-parent job as linked: delivers the result, never acks, controls allowed", async () => {
		const deliveries: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			deliveries.push(completion);
		});
		const root = f.manager.getSessionId();
		const startTime = new Date().toISOString();
		// The job's durable parent is a different session; this root is only in
		// secondary_parents, the shape `run{secondary_parents}`/`link` produces.
		f.peer.metadata = {
			machine: "worker1",
			session_id: "remote-session",
			parent_session_id: "owner-session",
			root_session_id: "owner-root",
			parent_agent_id: "OwnerAgent",
			parent_tool_call_id: "owner_tool_call",
			secondary_parents: [{ root_session_id: root }],
			title: "SharedJob",
			steerable: true,
			start_time: startTime,
		};
		f.peer.jobs = [
			{
				job_id: "sub_shared",
				status: "running",
				root_session_id: "owner-root",
				secondary_parents: [{ root_session_id: root }],
				start_time: startTime,
			},
		];
		await f.service.restore();
		await settleMicrotasksUntil(() => f.registry.get("sub_shared") !== undefined);
		// Linked, not adopted and not silently consumed: it fans the result out here.
		expect(f.service.isAdopted("sub_shared")).toBe(false);
		// Its recorded parent agent is the owner's, so it is not counted under "Main".
		expect(f.service.running().map(ref => ref.id)).toEqual(["sub_shared"]);
		// Linked parents share control: steering goes to the job's RPC pipe.
		expect(f.service.capabilities("sub_shared").steer.available).toBe(true);
		expect(f.service.capabilities("sub_shared").cancel.available).toBe(true);

		f.peer.status = "done";
		await pollNow(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "shared output")] });
		vi.advanceTimersByTime(1000);
		await settleMicrotasksUntil(() => deliveries.length === 1);
		expect(deliveries[0].link.jobId).toBe("sub_shared");
		expect(deliveries[0].link.linked).toBe(true);
		await settleMicrotasksUntil(() => journalActions(f.manager).includes("consumed"));
		// ack_capture stays owner-only even though the linked session consumed the result.
		expect(callsNamed(f, "ack_capture")).toHaveLength(0);
		expect(f.service.ended().map(job => job.jobId)).toEqual(["sub_shared"]);
	});

	it("links an owned job to secondary parents with its ack identity", async () => {
		const f = fixture();
		f.peer.metadata = { ...f.peer.metadata, session_id: "child-session" };
		await start(f);
		await poll(f, { next_cursor: 1, stream_closed: true, events: [messageEnd(1, "one")] });
		f.peer.linkResponse = { job_id: "sub_bridge", linked: 1 };
		const payload = await f.service.link("sub_bridge", ["other-root"]);
		expect(payload.job_id).toBe("sub_bridge");
		const call = callsNamed(f, "link").at(-1)!;
		expect(call.arguments.secondary_parents).toEqual(["other-root"]);
		// The owner proves itself with the same identity ack_capture uses.
		expect(call.arguments.parent_tool_call_id).toBe("spawn-call");
		expect(call.arguments.root_session_id).toBe(f.manager.getSessionId());
	});
});

describe("Supervisor journal noise", () => {
	it("aggregates malformed-entry warnings to one per job on restore", async () => {
		const f = fixture();
		await start(f);
		await poll(f, { next_cursor: 1, events: [messageEnd(1, "one")] });
		const spawnEntry = f.manager
			.getEntries()
			.find(
				entry =>
					entry.type === "custom" &&
					entry.customType === SUPERVISOR_JOB_ENTRY &&
					isRecord(entry.data) &&
					entry.data.action === "spawn",
			);
		expect(spawnEntry).toBeDefined();
		const spawnData = spawnEntry?.type === "custom" && isRecord(spawnEntry.data) ? spawnEntry.data : {};
		const root = f.manager.getSessionId();
		const endpointId = String(spawnData.endpointId);
		const corrupt = (cursor: number) =>
			f.manager.appendCustomEntry(SUPERVISOR_JOB_ENTRY, {
				version: 1,
				rootSessionId: root,
				endpointId,
				jobId: "sub_bridge",
				action: "checkpoint",
				checkpoint: {
					fromCursor: cursor,
					cursor: cursor + 1,
					reset: false,
					transcriptBase: 0,
					lines: [],
					eventsComplete: false,
					status: "running",
					execution: { backend: "supervisor", jobId: "sub_bridge" },
					progress: {
						toolCount: 0,
						requests: 0,
						tokens: 0,
						cost: 0,
						durationMs: 0,
						recentTools: [],
						recentOutput: [],
					},
				},
			});
		// Gaps between them: a contiguous cursor-only run collapses into one checkpoint on load.
		corrupt(40);
		corrupt(50);
		corrupt(60);
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		await reopen(f, { crash: true });
		const malformed = warn.mock.calls.filter(call => String(call[0]).includes("malformed"));
		expect(malformed).toHaveLength(1);
		expect(String(malformed[0]![0])).toContain("3 malformed Supervisor journal entries");
		expect(malformed[0]![1]).toMatchObject({ jobId: "sub_bridge" });
	});
});

describe("Supervisor waves", () => {
	/** A wave test's fixture: each spawn is its own job, and `delivered` records `jobId:status` per completion. */
	function waveFixture(): { f: Fixture; delivered: string[] } {
		const delivered: string[] = [];
		const f = fixture(async completion => {
			delivered.push(`${completion.link.jobId}:${completion.status}`);
		});
		f.peer.perJob = true;
		return { f, delivered };
	}

	async function spawn(f: Fixture, jobId: string, wave?: string): Promise<void> {
		f.peer.nextJobId = jobId;
		await f.service.start(
			{ parentSessionId: f.manager.getSessionId(), parentAgentId: "Main", parentToolCallId: `spawn-${jobId}` },
			{ prompt: `Task ${jobId}`, steerable: true, ...(wave ? { wave } : {}) },
		);
	}

	function end(f: Fixture, jobId: string, status: "done" | "error" | "canceled" = "done"): void {
		f.peer.own.get(jobId)!.status = status;
	}

	/** Advances the observers' poll timers until `predicate` holds. */
	async function driveUntil(predicate: () => boolean): Promise<void> {
		for (let step = 0; step < 50; step++) {
			if (predicate()) return;
			vi.advanceTimersByTime(1000);
			for (let tick = 0; tick < 200; tick++) await Promise.resolve();
		}
		throw new Error("Supervisor wave did not reach the expected state");
	}

	it("holds a wave until its last member settles, then delivers it in spawn order without touching other jobs", async () => {
		const { f, delivered } = waveFixture();
		await spawn(f, "sub_first", "build");
		await spawn(f, "sub_second", "build");
		await spawn(f, "sub_alone");
		await spawn(f, "sub_other", "lint");
		end(f, "sub_first");
		end(f, "sub_alone");
		end(f, "sub_other");
		await driveUntil(() => delivered.length === 2);
		expect(delivered.toSorted()).toEqual(["sub_alone:done", "sub_other:done"]);
		expect(f.peer.calls.find(call => call.name === "run")?.arguments).not.toHaveProperty("wave");

		// A failed member settles the wave too, and its failure is delivered with the rest.
		end(f, "sub_second", "error");
		await driveUntil(() => delivered.length === 4);
		expect(delivered.slice(2)).toEqual(["sub_first:done", "sub_second:error"]);
	});

	it("releases the wave when its last running member is cancelled", async () => {
		const { f, delivered } = waveFixture();
		await spawn(f, "sub_first", "build");
		await spawn(f, "sub_second", "build");
		end(f, "sub_second");
		await driveUntil(() => f.service.getRef("sub_second")?.status === "idle");
		expect(delivered).toEqual([]);

		end(f, "sub_first", "canceled");
		await driveUntil(() => delivered.length === 2);
		expect(delivered).toEqual(["sub_first:canceled", "sub_second:done"]);
	});
});

describe("Supervisor idempotent replays", () => {
	function keyedFixture(): { f: Fixture; delivered: string[] } {
		const delivered: string[] = [];
		const f = fixture(async completion => {
			delivered.push(`${completion.link.jobId}:${completion.status}`);
		});
		f.peer.perJob = true;
		return { f, delivered };
	}

	function keyedSpawn(f: Fixture, jobId: string, toolCallId: string, key: string) {
		f.peer.nextJobId = jobId;
		return f.service.start(
			{ parentSessionId: f.manager.getSessionId(), parentAgentId: "Main", parentToolCallId: toolCallId },
			{ prompt: "Keyed task", steerable: true, idempotency_key: key },
		);
	}

	async function advance(steps: number, until: () => boolean = () => false): Promise<void> {
		for (let step = 0; step < steps; step++) {
			if (until()) return;
			vi.advanceTimersByTime(1000);
			for (let tick = 0; tick < 200; tick++) await Promise.resolve();
		}
	}

	const spawns = (f: Fixture) => journalActions(f.manager).filter(action => action === "spawn").length;

	it("returns a completed keyed job to a later call without tracking, journaling or delivering it again", async () => {
		const { f, delivered } = keyedFixture();
		await keyedSpawn(f, "sub_keyed", "spawn-first", "key-1");
		f.peer.own.get("sub_keyed")!.status = "done";
		await advance(50, () => delivered.length === 1);
		expect(delivered).toEqual(["sub_keyed:done"]);

		const replay = await keyedSpawn(f, "sub_unused", "spawn-retry", "key-1");
		expect(replay).toMatchObject({ job_id: "sub_keyed", status: "done", idempotent_replay: true });
		expect(f.service.tracks("sub_unused")).toBe(false);
		expect(spawns(f)).toBe(1);
		await advance(10);
		expect(delivered).toEqual(["sub_keyed:done"]);
	});

	it("returns a keyed job another session launched without adopting it", async () => {
		const { f } = keyedFixture();
		f.peer.keyed.set("key-2", {
			job_id: "sub_foreign",
			parent_session_id: "other-session",
			root_session_id: "other-root",
			parent_agent_id: "Other",
			parent_tool_call_id: "other-call",
			steerable: true,
		});
		const replay = await keyedSpawn(f, "sub_unused", "spawn-call", "key-2");
		expect(replay).toMatchObject({ job_id: "sub_foreign", idempotent_replay: true });
		expect(f.service.tracks("sub_foreign")).toBe(false);
		expect(f.registry.list()).toEqual([]);
		expect(spawns(f)).toBe(0);
	});

	it("tracks this parent's own keyed launch whose linkage was never journaled exactly once, under its original call", async () => {
		const { f } = keyedFixture();
		await f.service.restore();
		const launched = {
			job_id: "sub_lost",
			parent_session_id: f.manager.getSessionId(),
			root_session_id: f.service.rootSessionId,
			parent_agent_id: "Main",
			parent_tool_call_id: "crashed-call",
			steerable: true,
		};
		f.peer.keyed.set("key-3", launched);
		f.peer.own.set("sub_lost", { metadata: { ...launched }, status: "running" });

		await keyedSpawn(f, "sub_unused", "retry-1", "key-3");
		await keyedSpawn(f, "sub_unused", "retry-2", "key-3");
		expect(f.registry.list().map(ref => ref.id)).toEqual(["sub_lost"]);
		expect(spawns(f)).toBe(1);
		expect(f.peer.calls.filter(call => call.name === "run")).toHaveLength(2);
	});
});

describe("Supervisor worker reports", () => {
	const blocked = {
		status: "blocked",
		summary: "The staging token is missing",
		evidence: ["deploy.log: 401 Unauthorized"],
		requestedActions: ["Ask the user for a staging token"],
	};

	function reportFixture(): { f: Fixture; completions: SupervisorJobCompletion[] } {
		const completions: SupervisorJobCompletion[] = [];
		const f = fixture(async completion => {
			completions.push(completion);
		});
		f.peer.perJob = true;
		return { f, completions };
	}

	function spawn(f: Fixture, jobId: string, mode?: WorkerResultMode, extra: Record<string, unknown> = {}) {
		f.peer.nextJobId = jobId;
		return f.service.start(
			{ parentSessionId: f.manager.getSessionId(), parentAgentId: "Main", parentToolCallId: `call-${jobId}` },
			{ prompt: "Deploy staging", steerable: true, ...extra },
			undefined,
			undefined,
			mode,
		);
	}

	function finish(f: Fixture, jobId: string, status: string, report: string): void {
		f.peer.ownReports.set(jobId, report);
		f.peer.own.get(jobId)!.status = status;
	}

	async function advance(until: () => boolean): Promise<void> {
		for (let step = 0; step < 50 && !until(); step++) {
			vi.advanceTimersByTime(1000);
			for (let tick = 0; tick < 200; tick++) await Promise.resolve();
		}
	}

	const of = (completions: SupervisorJobCompletion[], jobId: string) =>
		completions.find(completion => completion.link.jobId === jobId);

	it("sends the contract only to an opted-in job and delivers its checked report beside the run status", async () => {
		const { f, completions } = reportFixture();
		await spawn(f, "sub_plain");
		await spawn(f, "sub_report", "status");
		expect(f.peer.calls.filter(call => call.name === "run").map(call => call.arguments.prompt)).toEqual([
			"Deploy staging",
			workerResultPrompt("Deploy staging", "status"),
		]);
		finish(f, "sub_plain", "done", JSON.stringify(blocked));
		finish(f, "sub_report", "done", `\n${JSON.stringify(blocked)}\n`);
		await advance(() => completions.length === 2);

		const report = of(completions, "sub_report")!;
		expect(report.status).toBe("done");
		// Respawn refusal compares the task the caller gave, not the contract appended to it.
		expect(report.link).toMatchObject({ task: "Deploy staging", workerResult: "status" });
		expect(report.workerReport).toMatchObject({ mode: "status", state: "valid", value: blocked });
		expect(of(completions, "sub_plain")!.workerReport).toBeUndefined();
	});

	it("refuses a fenced report and never reads a failed run's diagnostics as a report", async () => {
		const { f, completions } = reportFixture();
		await spawn(f, "sub_fenced", "status");
		await spawn(f, "sub_failed", "status");
		finish(f, "sub_fenced", "done", `\`\`\`json\n${JSON.stringify(blocked)}\n\`\`\``);
		finish(f, "sub_failed", "error", JSON.stringify({ ...blocked, status: "completed" }));
		await advance(() => completions.length === 2);

		expect(of(completions, "sub_fenced")!.workerReport).toMatchObject({ state: "invalid" });
		const failed = of(completions, "sub_failed")!;
		expect(failed.status).toBe("error");
		expect(failed.workerReport).toMatchObject({ state: "unavailable" });
		expect(failed.result.report).toBe(JSON.stringify({ ...blocked, status: "completed" }));
	});

	it("keeps the contract across a restart and checks one report once for delivery and result", async () => {
		const { f, completions } = reportFixture();
		await spawn(f, "sub_durable", "status");
		await reopen(f);
		finish(f, "sub_durable", "done", JSON.stringify(blocked));
		await advance(() => completions.length === 1);

		const delivered = completions[0]!.workerReport;
		expect(delivered).toMatchObject({ state: "valid", value: blocked });
		const read = await f.service.workerReport("sub_durable", {
			job_id: "sub_durable",
			status: "done",
			report: JSON.stringify(blocked),
		});
		expect(read).toBe(delivered);
	});

	it("never applies a contract to a keyed job another session launched", async () => {
		const { f } = reportFixture();
		f.peer.keyed.set("deploy-1", {
			job_id: "sub_foreign",
			parent_session_id: "other-session",
			root_session_id: "other-root",
			parent_agent_id: "Other",
			parent_tool_call_id: "other-call",
			steerable: true,
		});
		const replay = await spawn(f, "sub_unused", "status", { idempotency_key: "deploy-1" });
		expect(replay).toMatchObject({ job_id: "sub_foreign", idempotent_replay: true });
		expect(f.service.tracks("sub_foreign")).toBe(false);
		await expect(
			f.service.workerReport("sub_foreign", {
				job_id: "sub_foreign",
				status: "done",
				report: JSON.stringify(blocked),
			}),
		).rejects.toThrow("not owned");
	});
});
