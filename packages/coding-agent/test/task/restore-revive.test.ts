/**
 * `omp --restore` end to end for a subagent: a transcript a crash cut off mid tool
 * call is revived from disk, its cut-off call runs again, the agent answers, and the
 * parent receives the answer as the subagent's job.
 */
import { expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { recordSessionActivation } from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverAgents } from "@oh-my-pi/pi-coding-agent/task/discovery";
import { createPersistedSubagentReviverFactory } from "@oh-my-pi/pi-coding-agent/task/persisted-revive";
import { QUOTA_RECOVERY_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/task/quota-recovery";
import { restoreSession } from "@oh-my-pi/pi-coding-agent/task/restore";
import { buildWorkPoolOutputSchema } from "@oh-my-pi/pi-coding-agent/task/workpool-yield";
import { useMockWorkspace } from "../helpers/Ucodingagen10";
import { localSession } from "../helpers/local-session";
import { createTaskModelFixture } from "../helpers/model-fixtures";

const AGENT_ID = "Restored";
const MOCK_API_SOURCE = "test/restore-revive";
const workspace = useMockWorkspace("omp-restore-revive-", MOCK_API_SOURCE, { jobs: true });

/** Creates a main session whose process recorded its activation before the crash; restore only revives later work. */
function createCrashedMain(cwd: string, sessionsDir: string): SessionManager {
	setSystemTime(new Date("2026-10-09T00:00:00Z"));
	const main = SessionManager.create(cwd, sessionsDir);
	recordSessionActivation(main);
	setSystemTime();
	return main;
}

/** Reopens the main session as the restoring process, which records its own activation. */
async function openRestoringMain(mainFile: string): Promise<SessionManager> {
	const active = await SessionManager.open(mainFile);
	recordSessionActivation(active);
	return active;
}

const SPAWN_MODEL = "primary";
const HANDOFF_MODEL = "fallback";
const BACKGROUND_RESULT = "background job finished";
const OPERATOR_PROMPT = "operator asks for a status";

/** One streamed chat-completions reply: assistant text, or a single tool call. */
function chatReply(reply: string | { id: string; name: string; arguments: unknown }): Response {
	const delta =
		typeof reply === "string"
			? { content: reply }
			: {
					tool_calls: [
						{
							index: 0,
							id: reply.id,
							type: "function",
							function: { name: reply.name, arguments: JSON.stringify(reply.arguments) },
						},
					],
				};
	const chunk = (body: object) =>
		`data: ${JSON.stringify({ id: "restore-read", object: "chat.completion.chunk", choices: [body] })}\n\n`;
	return new Response(
		chunk({ index: 0, delta, finish_reason: null }) +
			chunk({ index: 0, delta: {}, finish_reason: typeof reply === "string" ? "stop" : "tool_calls" }) +
			"data: [DONE]\n\n",
		{ headers: { "Content-Type": "text/event-stream" } },
	);
}

/**
 * Writes a main session whose subagent died inside its `read` call (no tool result, no
 * exit record), restores the session, and returns the answer the parent received with
 * the `read` results and efforts each model saw when the cut-off call ran again, and
 * the id of every job the parent received once all settled.
 * `handoff` records a prewalk handoff to `high` effort before the cut-off call;
 * `fallback` follows that handoff with a retry fallback hop back to the spawn model.
 * `yields` gives the subagent the `yield` tool, which it answers with.
 * `pause` makes the revived subagent start a background job and end its turn, pausing
 * its run until the job's result arrives: `async-result` lets the result wake it,
 * `user-prompt` first has the operator prompt it and get a `yield` in that pause.
 * The job is an eval cell, which holds the run; `backgroundKind: "bash"` starts a bash
 * job, which passes to the parent (`task.pendingJobs: handoff`) instead.
 * `workPoolBatch` makes the subagent a workpool worker cut off in its second batch: its
 * spawn recorded the first batch's keyed schema, its last model call the second batch's
 * item, which it answers with a keyed `yield`.
 */
async function restoreInterruptedChild(
	options: {
		transcript?: "handoff" | "fallback";
		perCallModel?: boolean;
		yields?: boolean;
		pause?: "async-result" | "user-prompt";
		backgroundKind?: "eval" | "bash";
		workPoolBatch?: boolean;
		quotaPause?: boolean;
	} = {},
) {
	const background = Promise.withResolvers<string>();
	const paused = Promise.withResolvers<void>();
	let yieldCalls = 0;
	const cwd = workspace.join("home", "work");
	const notes = path.join(cwd, "notes.txt");
	await Bun.write(notes, "the answer is 42\n");
	const readResults: Record<string, string[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const readEfforts: Record<string, (Effort | undefined)[]> = { [SPAWN_MODEL]: [], [HANDOFF_MODEL]: [] };
	const readModels: string[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as {
				model: string;
				reasoning_effort?: Effort;
				tools?: unknown[];
				messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
			};
			const last = body.messages.at(-1);
			const restoredRead = last?.role === "tool" && last.tool_call_id === "call_read";
			if (restoredRead) {
				(readResults[body.model] ??= []).push(JSON.stringify(last.content));
				(readEfforts[body.model] ??= []).push(body.reasoning_effort);
				readModels.push(body.model);
			}
			const yieldWith = (data: string) =>
				chatReply({ id: `call_yield_${++yieldCalls}`, name: "yield", arguments: { data } });
			if (last?.role === "tool" && last.tool_call_id?.startsWith("call_yield_")) return chatReply("done");
			// Only the subagent's own turns carry tools; a side request (a session label) never yields.
			if (options.pause && body.tools?.length) {
				const seen = JSON.stringify(last);
				for (const [cue, data] of [
					[BACKGROUND_RESULT, "final answer"],
					[OPERATOR_PROMPT, "status for the operator"],
				]) {
					if (seen.includes(cue)) return yieldWith(data);
				}
				if (restoredRead) {
					workspace.manager.register(options.backgroundKind ?? "eval", "background", () => background.promise, {
						id: "background",
						ownerId: AGENT_ID,
					});
					queueMicrotask(paused.resolve);
					return chatReply("waiting on a background job");
				}
			}
			if (!restoredRead) return chatReply("label");
			const answer = `restored: 42 (${body.model})`;
			if (options.workPoolBatch) {
				return chatReply({ id: `call_yield_${++yieldCalls}`, name: "yield", arguments: { key: 1, data: answer } });
			}
			return options.yields ? yieldWith(answer) : chatReply(answer);
		},
	});
	const fixture = createTaskModelFixture(undefined, { baseUrl: `${server.url.origin}/v1` });
	const { authStorage, modelRegistry } = fixture;
	const model =
		options.transcript === "handoff" && !options.perCallModel ? fixture.models.fallback : fixture.models.primary;
	let active: SessionManager | undefined;
	try {
		// The process died inside the child's `read`: no tool result or exit record.
		const main = createCrashedMain(cwd, workspace.join("sessions"));
		main.appendMessage({ role: "user", content: "fan out", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted session file");
		await main.ensureOnDisk();
		await main.close();
		const child = await SessionManager.open(
			path.join(mainFile.slice(0, -6), `${AGENT_ID}.jsonl`),
			undefined,
			undefined,
			{
				initialCwd: cwd,
				parentSession: mainFile,
				suppressBreadcrumb: true,
			},
		);
		const workPoolItem = { id: "pool#3", index: 1 };
		child.appendSessionInit({
			systemPrompt: ["test"],
			task: "report what notes.txt says",
			tools: options.yields || options.workPoolBatch ? ["read", "yield"] : ["read"],
			agent: "task",
			modelRole: "slow",
			resolvedModel: fixture.selectors.primary,
			...(options.workPoolBatch
				? {
						outputSchema: buildWorkPoolOutputSchema([{ id: "pool#1", index: 1 }]),
						outputSchemaMode: "strict" as const,
						workPoolYieldItems: [workPoolItem],
					}
				: {}),
			...(options.perCallModel
				? {
						perCallModel: true,
						perCallModelIdentity: fixture.selectors.primary,
						perCallThinkingLevel: Effort.Medium,
					}
				: {}),
		});
		child.appendModelChange(fixture.selectors.primary, "slow");
		child.appendThinkingLevelChange(Effort.Medium, Effort.Medium);
		child.appendMessage({ role: "user", content: "report what notes.txt says", timestamp: Date.now() });
		if (options.transcript) {
			child.appendModelChange(fixture.selectors.fallback, "prewalk");
			child.appendThinkingLevelChange(Effort.High, Effort.High);
		}
		if (options.transcript === "fallback") {
			child.appendModelChange(fixture.selectors.primary, "fallback", {
				retryFallback: {
					role: "slow",
					originalSelector: fixture.selectors.fallback,
					originalThinkingLevel: Effort.High,
					pinned: true,
				},
			});
		}
		child.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: notes } }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		if (options.quotaPause) {
			// The tool already ran. The next provider request failed, then the
			// process stopped during a quota pause. A second read would return 42.
			child.appendMessage({
				role: "toolResult",
				toolCallId: "call_read",
				toolName: "read",
				content: [{ type: "text", text: "saved answer: 17" }],
				isError: false,
				timestamp: Date.now(),
			});
			child.appendMessage({
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "error",
				errorMessage: "429 usage limit",
				timestamp: Date.now(),
			});
			child.appendCustomEntry(QUOTA_RECOVERY_CUSTOM_TYPE, {
				phase: "pause",
				attempt: 2,
				resetAtMs: Date.now() - 1,
				deadlineMs: Date.now() + 60_000,
				errorMessage: "429 usage limit",
			});
		}
		await child.close();
		active = await openRestoringMain(mainFile);

		const settings = Settings.isolated({
			"task.agentIdleTtlMs": 0,
			"modelPolicy.select": "on",
			"compaction.enabled": false,
			"retry.enabled": !!options.quotaPause,
			"todo.enabled": false,
			"todo.reminders": false,
			"advisor.enabled": false,
			// Current role settings differ from the saved worker selection.
			modelRoles: {
				default: fixture.selectors.unassigned,
				slow: fixture.selectors.unassigned,
				smol: fixture.selectors.primary,
			},
			defaultThinkingLevel: Effort.Medium,
		});
		const session = {
			sessionManager: active,
			asyncJobManager: workspace.manager,
			settings,
			getSessionAgents: () => [],
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			preparedExtensions: undefined,
			restoreInterruptedTurn: async () => false,
		} as unknown as AgentSession;
		AgentLifecycleManager.global().setPersistedSubagentReviverFactory(
			createPersistedSubagentReviverFactory({ session, authStorage, modelRegistry, settings, enableLsp: false }),
			() => 0,
		);
		const delivered = Promise.withResolvers<string>();
		const deliveredIds: string[] = [];
		workspace.manager.registerDeliverySink(MAIN_AGENT_ID, (jobId, text) => {
			deliveredIds.push(jobId);
			delivered.resolve(text);
		});

		const outcome = await restoreSession(session);
		expect(outcome.subagents).toEqual([AGENT_ID]);
		if (options.pause) {
			await paused.promise;
			const child = AgentRegistry.global().get(AGENT_ID)?.session;
			if (!child || !isLocalAgentSession(child)) throw new Error("Expected the revived subagent to be live here");
			await child.waitForIdle();
			if (options.pause === "user-prompt") {
				await child.prompt(OPERATOR_PROMPT);
				await child.waitForIdle();
			}
			// A bash job passes to the parent: the answer arrives while it still runs.
			if (options.backgroundKind !== "bash") background.resolve(BACKGROUND_RESULT);
		}
		const deliveredText = await delivered.promise;
		background.resolve(BACKGROUND_RESULT);
		await workspace.manager.waitForAll();
		await workspace.manager.drainDeliveries({ filter: { ownerId: MAIN_AGENT_ID }, timeoutMs: 5_000 });
		expect(readModels).toEqual([model.requestModelId ?? model.id]);
		return { delivered: deliveredText, deliveredIds, readResults, readEfforts };
	} finally {
		await AgentLifecycleManager.global().dispose();
		await active?.close();
		fixture.close();
		await server.stop(true);
	}
}

it("waits for a restored live parent, not the parent's job completion", async () => {
	const parentId = "RestoreParent";
	const childId = "RestoreParent.ReadChild";
	const parentName = "RestoreParentAgent";
	const childName = "RestoreReadChildAgent";
	const parentTask = "continue the parent work";
	const childTask = "report what nested-notes.txt says";
	const cwd = workspace.join("home", "nested-work");
	const agentsDir = path.join(cwd, ".omp", "agents");
	await fs.mkdir(agentsDir, { recursive: true });
	const notes = path.join(cwd, "nested-notes.txt");
	await Bun.write(notes, "the nested answer is 84\n");

	const parentReviveEntered = Promise.withResolvers<void>();
	const releaseParentRevive = Promise.withResolvers<void>();
	const childFactoryEntered = Promise.withResolvers<void>();
	const parentProviderEntered = Promise.withResolvers<void>();
	const releaseParentProvider = Promise.withResolvers<void>();
	type RequestBody = {
		model: string;
		reasoning_effort?: Effort;
		messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
	};
	const readRequests: RequestBody[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as RequestBody;
			const last = body.messages.at(-1);
			let response: string;
			if (last?.role === "tool") {
				readRequests.push(body);
				response = "child restored: 84";
			} else {
				parentProviderEntered.resolve();
				await releaseParentProvider.promise;
				response = "parent restored";
			}
			return new Response(
				`data: ${JSON.stringify({
					id: "nested-restore",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { content: response }, finish_reason: null }],
				})}\n\n` +
					'data: {"id":"nested-restore","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "Content-Type": "text/event-stream" } },
			);
		},
	});
	const fixture = createTaskModelFixture(undefined, { baseUrl: `${server.url.origin}/v1` });
	const settings = Settings.isolated({
		"task.agentIdleTtlMs": 0,
		"compaction.enabled": false,
		"retry.enabled": false,
		"retry.fallbackChains": {},
		"todo.enabled": false,
		"todo.reminders": false,
		"advisor.enabled": false,
		modelRoles: { default: `${fixture.selectors.primary}:low` },
	});
	let originalParent: AgentSession | undefined;
	let parentTranscript: SessionManager | undefined;
	let childTranscript: SessionManager | undefined;
	let active: SessionManager | undefined;

	try {
		await Bun.write(
			path.join(agentsDir, `${parentName}.md`),
			`---\nname: ${parentName}\ndescription: Parent restoration probe.\nmodel: ${fixture.selectors.parent}:high\n---\nparent restoration regression`,
		);
		await Bun.write(
			path.join(agentsDir, `${childName}.md`),
			`---\nname: ${childName}\ndescription: Child restoration probe.\n---\nchild restoration regression`,
		);
		const definitions = await discoverAgents(cwd);
		const parentDefinition = definitions.agents.find(agent => agent.name === parentName);
		const childDefinition = definitions.agents.find(agent => agent.name === childName);
		if (!parentDefinition || !childDefinition) throw new Error("Expected both persisted agent definitions");
		expect(settings.getModelRoles()).toEqual({ default: `${fixture.selectors.primary}:low` });
		expect(childDefinition.model).toBeUndefined();
		const main = createCrashedMain(cwd, workspace.join("nested-sessions"));
		main.appendMessage({ role: "user", content: "continue nested work", timestamp: Date.now() });
		const mainFile = main.getSessionFile();
		if (!mainFile) throw new Error("Expected a persisted main session");
		await main.ensureOnDisk();
		await main.close();
		const parentFile = path.join(mainFile.slice(0, -6), `${parentId}.jsonl`);
		parentTranscript = await SessionManager.open(parentFile, undefined, undefined, {
			initialCwd: cwd,
			parentSession: mainFile,
			suppressBreadcrumb: true,
		});
		await parentTranscript.setSessionName("Parent restoration probe", "user");
		const { session: liveParent } = await createAgentSession({
			cwd,
			authStorage: fixture.authStorage,
			modelRegistry: fixture.modelRegistry,
			settings,
			model: fixture.models.parent,
			thinkingLevel: Effort.High,
			sessionManager: parentTranscript,
			agentId: parentId,
			agentName: parentName,
			parentAgentId: MAIN_AGENT_ID,
			parentTaskPrefix: parentId,
			taskDepth: 1,
			asyncJobManager: workspace.manager,
			systemPrompt: () => [parentDefinition.systemPrompt],
			toolNames: ["read"],
			restrictToolNames: true,
			spawns: "",
			cacheWarming: "off",
			enableLsp: false,
			enableMCP: false,
			enableIrc: false,
			hasUI: false,
		});
		originalParent = liveParent;
		expect(liveParent.model?.id).toBe(fixture.models.parent.id);
		expect(liveParent.thinkingLevel).toBe(Effort.High);
		parentTranscript.appendSessionInit({
			systemPrompt: [parentDefinition.systemPrompt],
			task: parentTask,
			tools: ["read"],
			restrictToolNames: true,
			agent: parentName,
			resolvedModel: fixture.selectors.parent,
		});
		parentTranscript.appendMessage({ role: "user", content: parentTask, timestamp: Date.now() });

		childTranscript = await SessionManager.open(
			path.join(parentFile.slice(0, -6), `${childId}.jsonl`),
			undefined,
			undefined,
			{ initialCwd: cwd, parentSession: parentFile, suppressBreadcrumb: true },
		);
		await childTranscript.setSessionName("Child restoration probe", "user");
		childTranscript.appendSessionInit({
			systemPrompt: [childDefinition.systemPrompt],
			task: childTask,
			tools: ["read"],
			restrictToolNames: true,
			agent: childName,
			modelRole: "default",
			resolvedModel: fixture.selectors.parent,
		});
		childTranscript.appendThinkingLevelChange(Effort.High);
		childTranscript.appendMessage({ role: "user", content: childTask, timestamp: Date.now() });
		childTranscript.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "call_nested_read", name: "read", arguments: { path: notes } }],
			api: fixture.models.parent.api,
			provider: fixture.models.parent.provider,
			model: fixture.models.parent.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: Date.now(),
		});
		await childTranscript.close();
		childTranscript = undefined;
		await originalParent.dispose();
		originalParent = undefined;
		parentTranscript = undefined;

		active = await openRestoringMain(mainFile);
		const rootRestoreTurn = vi.fn(async () => false);
		const session = {
			sessionManager: active,
			asyncJobManager: workspace.manager,
			model: fixture.models.primary,
			thinkingLevel: Effort.Low,
			agent: { state: { disableReasoning: false } },
			settings,
			getSessionAgents: () => [],
			effectiveExtensionRoots: { explicit: [], mode: "merge", configured: [], configuredLevel: "user" },
			preparedExtensions: undefined,
			restoreInterruptedTurn: rootRestoreTurn,
		} as unknown as AgentSession;
		const registry = AgentRegistry.global();
		const lifecycle = AgentLifecycleManager.global();
		const persistedFactory = createPersistedSubagentReviverFactory({
			session,
			authStorage: fixture.authStorage,
			modelRegistry: fixture.modelRegistry,
			settings,
			enableLsp: false,
		});
		const childFactoryEntries: string[] = [];
		let parentAtChildFactory: AgentSession | undefined;
		lifecycle.setPersistedSubagentReviverFactory(
			async ref => {
				if (ref.id === childId) {
					childFactoryEntries.push(ref.id);
					const parentSession = registry.get(parentId)?.session;
					parentAtChildFactory = parentSession ? localSession(parentSession) : undefined;
					childFactoryEntered.resolve();
				}
				const revive = await persistedFactory(ref);
				if (!revive || "refused" in revive) throw new Error(`Expected a real persisted reviver for ${ref.id}`);
				if (ref.id !== parentId) return revive;
				return async expectedRef => {
					parentReviveEntered.resolve();
					await releaseParentRevive.promise;
					return revive(expectedRef);
				};
			},
			() => 0,
		);
		const parentDelivered = Promise.withResolvers<string>();
		workspace.manager.registerDeliverySink(MAIN_AGENT_ID, (_jobId, text) => {
			parentDelivered.resolve(text);
		});

		const outcome = await restoreSession(session);
		await parentReviveEntered.promise;
		expect(outcome).toEqual({ turn: false, subagents: [parentId, childId] });
		expect(rootRestoreTurn).toHaveBeenCalledTimes(1);
		const parentJob = workspace.manager.getJob(parentId);
		const childJob = workspace.manager.getJob(childId);
		if (!parentJob || !childJob) throw new Error("Expected both interrupted jobs to be registered");
		expect(parentJob).toMatchObject({ status: "running", ownerId: MAIN_AGENT_ID });
		expect(childJob).toMatchObject({ status: "running", queued: true, ownerId: parentId });
		expect(registry.get(childId)?.parentId).toBe(parentId);
		expect(registry.get(parentId)?.session).toBeNull();
		expect(childFactoryEntries).toEqual([]);

		releaseParentRevive.resolve();
		await childFactoryEntered.promise;
		expect(parentAtChildFactory?.isDisposed).toBe(false);
		expect(parentAtChildFactory?.model?.id).toBe(fixture.models.parent.id);
		expect(parentAtChildFactory?.thinkingLevel).toBe(Effort.High);
		await parentProviderEntered.promise;
		await childJob.promise;
		expect(childFactoryEntries).toEqual([childId]);
		expect(childJob).toMatchObject({ status: "completed", queued: false });
		expect(childJob.resultText).toContain("child restored: 84");
		expect(readRequests).toHaveLength(1);
		expect(readRequests[0]).toMatchObject({ model: fixture.models.parent.id, reasoning_effort: Effort.High });
		expect(JSON.stringify(readRequests[0]?.messages.at(-1)?.content)).toContain("the nested answer is 84");
		const revivedChild = registry.get(childId)?.session;
		expect(revivedChild?.model?.id).toBe(fixture.models.parent.id);
		expect(revivedChild?.thinkingLevel).toBe(Effort.High);
		expect(revivedChild?.agent.state.messages.findLast(message => message.role === "assistant")).toMatchObject({
			provider: fixture.models.parent.provider,
			model: fixture.models.parent.id,
			stopReason: "stop",
		});
		// Parent completion cannot be the gate for nested tool replay.
		expect(parentJob.status).toBe("running");
		expect(parentJob.resultText).toBeUndefined();
		expect(parentAtChildFactory?.isStreaming).toBe(true);
		releaseParentProvider.resolve();
		await parentJob.promise;
		expect(parentJob.status).toBe("completed");
		expect(await parentDelivered.promise).toContain("parent restored");
	} finally {
		releaseParentRevive.resolve();
		releaseParentProvider.resolve();
		try {
			await workspace.manager.waitForAll();
			if (originalParent) await originalParent.dispose();
			else await parentTranscript?.close();
			await childTranscript?.close();
			await active?.close();
		} finally {
			server.stop(true);
			fixture.close();
		}
	}
}, 20_000);

it("revives a subagent a crash cut off mid tool call, runs the call again, and delivers its answer to the parent", async () => {
	const { delivered, readResults } = await restoreInterruptedChild();

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]![0]).toContain("the answer is 42");
}, 20_000);

it("resumes a quota-paused worker once after restart with the saved tool outcome", async () => {
	const { delivered, deliveredIds, readResults } = await restoreInterruptedChild({ quotaPause: true, yields: true });
	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toEqual([expect.stringContaining("saved answer: 17")]);
}, 20_000);

it("revives a subagent on the model and effort a prewalk handoff switched it to, not its spawn model", async () => {
	const { delivered, readResults, readEfforts } = await restoreInterruptedChild({ transcript: "handoff" });

	expect(delivered).toContain(`restored: 42 (${HANDOFF_MODEL})`);
	expect(readResults[HANDOFF_MODEL]).toHaveLength(1);
	expect(readResults[SPAWN_MODEL]).toEqual([]);
	expect(readEfforts[HANDOFF_MODEL]).toEqual([Effort.High]);
}, 20_000);

it("revives a subagent whose handoff target failed over on the spawn model, not the failed target", async () => {
	const { delivered, readResults } = await restoreInterruptedChild({ transcript: "fallback" });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[HANDOFF_MODEL]).toEqual([]);
}, 20_000);

it("revives an exact per-call worker without adopting a session-local handoff", async () => {
	const { delivered, readResults, readEfforts } = await restoreInterruptedChild({
		transcript: "handoff",
		perCallModel: true,
	});

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(readResults[HANDOFF_MODEL]).toEqual([]);
	expect(readEfforts[SPAWN_MODEL]).toEqual([Effort.Medium]);
}, 20_000);

it("delivers a revived subagent's yielded answer to the parent once, as its restore job", async () => {
	const { delivered, deliveredIds, readResults } = await restoreInterruptedChild({ yields: true });

	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
	expect(readResults[SPAWN_MODEL]).toHaveLength(1);
	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getAllJobs().map(job => job.id)).toEqual([AGENT_ID]);
}, 20_000);

it("hands a revived subagent's still-running bash job to the parent and delivers its answer at once", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({
		yields: true,
		pause: "async-result",
		backgroundKind: "bash",
	});

	expect(deliveredIds).toEqual([AGENT_ID, "background"]);
	expect(delivered).toMatch(/<handed-off-jobs>[\s\S]*`background`[\s\S]*<\/handed-off-jobs>/);
	expect(workspace.manager.getJob("background")?.ownerId).toBe(MAIN_AGENT_ID);
}, 20_000);

it("completes a revived workpool worker's later batch against that batch's items, not its first batch's", async () => {
	const { delivered, deliveredIds } = await restoreInterruptedChild({ workPoolBatch: true });

	expect(deliveredIds).toEqual([AGENT_ID]);
	expect(workspace.manager.getJob(AGENT_ID)?.status).toBe("completed");
	expect(delivered).not.toContain("schema_violation");
	expect(delivered).toContain(`restored: 42 (${SPAWN_MODEL})`);
}, 20_000);

// While the run waits on its background job the session is idle; a turn started then belongs to the same run.
it.each(["async-result", "user-prompt"] as const)(
	"delivers a revived subagent's answer once when a %s turn yields while its run is paused",
	async pause => {
		const { deliveredIds } = await restoreInterruptedChild({ yields: true, pause });

		expect(deliveredIds).toEqual([AGENT_ID]);
		expect(workspace.manager.getAllJobs().map(job => job.id)).not.toContain(`${AGENT_ID}-2`);
	},
	20_000,
);
