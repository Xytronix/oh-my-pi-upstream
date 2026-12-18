/**
 * Contracts: per-item blocking split in `task` spawns.
 *
 * An item whose agent type declares `blocking: true` runs inline (the call
 * waits on its result); non-blocking items in the same call still spawn as
 * background jobs. Previously blocking was all-or-nothing per call: one scout
 * in a batch silently dragged every sibling down the sync path — no job ids
 * despite the tool description promising them, the whole turn blocked on the
 * slowest worker, and every spawn died with the turn signal.
 *
 * 1. A mixed batch splits: the blocking item's result returns inline, the
 *    non-blocking item registers a job that keeps running past the return.
 * 2. Returned details reflect settled jobs (async.state converges), and
 *    post-return job updates keep the inline results — they never regress to
 *    an empty-results skeleton.
 * 3. An all-blocking batch stays fully synchronous (no jobs).
 * 4. Async schedule failure in a mixed call still returns the inline results
 *    and reports the failed spawn.
 */

import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress, TaskToolDetails } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
import { createTaskToolForFixture } from "../helpers/task-role-fixture";

const agents = [testAgent(), { ...testAgent("scout"), blocking: true }];

function batchItems(scout: string, sibling: string, siblingAgent = "task") {
	return {
		context: "ctx",
		tasks: [
			{ name: scout, agent: "scout", task: "Research." },
			{ name: sibling, agent: siblingAgent, task: "Build." },
		],
	};
}

describe("task per-item blocking split", () => {
	const createManager = useJobManagers();
	const createSession = (options: { manager?: AsyncJobManager } = {}) =>
		taskSession(
			{ "task.batch": true },
			{
				asyncJobManager: options.manager,
				getAgentId: () => null,
			},
		);
	const createTool = (manager: AsyncJobManager) => createTaskToolForFixture(createSession({ manager }));
	/** A manager whose completion deliveries land in `delivered`. */
	const delivering: AsyncJobManager[] = [];
	const deliveringManager = (delivered: string[]) => {
		const manager = new AsyncJobManager({ onJobComplete: jobId => void delivered.push(jobId) });
		delivering.push(manager);
		return manager;
	};
	afterEach(async () => {
		for (const manager of delivering.splice(0)) await manager.dispose({ timeoutMs: 1_000 });
	});

	function gateSpawns(...ids: string[]) {
		const gates = new Map(
			ids.map(id => [id, { started: Promise.withResolvers<void>(), finished: Promise.withResolvers<void>() }]),
		);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id, agent }) => {
			const gate = gates.get(id);
			if (!gate) throw new Error(`Unexpected spawn: ${id}`);
			gate.started.resolve();
			await gate.finished.promise;
			return taskResult(id, agent.name);
		});
		return {
			started: () => Promise.all([...gates.values()].map(gate => gate.started.promise)),
			finish: (id: string) => gates.get(id)!.finished.resolve(),
		};
	}

	it("waits for native Cursor subagents but keeps ordinary Cursor MCP task calls asynchronous", async () => {
		mockDiscovery(agents);
		const gates = [0, 1].map(() => ({
			started: Promise.withResolvers<void>(),
			release: Promise.withResolvers<void>(),
		}));
		let invocation = 0;
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const gate = gates[invocation++]!;
			const id = options.id!;
			const progress: AgentProgress = {
				index: 0,
				id,
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "Inspect",
				recentTools: [],
				recentOutput: [],
				toolCount: 2,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 1,
			};
			options.onProgress?.(progress);
			gate.started.resolve();
			await gate.release.promise;
			progress.status = "completed";
			options.onProgress?.(progress);
			return taskResult(id, options.agent.name);
		});
		const manager = createManager();
		const session = createSession({ manager });
		const task = await createTaskToolForFixture(session);
		// The live registry erases schema generics; the real TaskTool dispatch runs below.
		const registeredTask = task as unknown as AgentTool;
		const handlers = new CursorExecHandlers({ cwd: "/tmp", tools: new Map([["task", registeredTask]]) });
		let returned = false;
		try {
			const native = handlers
				.subagent({
					toolCallId: "native-child",
					subagentType: "task",
					prompt: "Inspect the workspace",
					readonly: false,
					runInBackground: false,
				})
				.then(result => {
					returned = true;
					return result;
				});
			await gates[0]!.started.promise;
			expect(returned).toBe(false);
			expect(manager.getRunningJobs()).toEqual([]);
			gates[0]!.release.resolve();
			const nativeResult = await native;
			expect(nativeResult).toMatchObject({ toolCallCount: 2 });
			expect(nativeResult).not.toHaveProperty("error");
			const ordinary = await handlers.mcp({
				toolName: "task",
				name: "task",
				toolCallId: "ordinary-task",
				providerIdentifier: "",
				rawArgs: {},
				args: {
					name: "McpTask",
					agent: "task",
					task: "Inspect another workspace",
					solutionSpace: "Read-only investigation",
				},
			});
			await gates[1]!.started.promise;
			expect(ordinary.details).toMatchObject({ async: { state: "running" } });
			expect(manager.getJob("McpTask")?.status).toBe("running");
			gates[1]!.release.resolve();
			await manager.getJob("McpTask")!.promise;
		} finally {
			for (const gate of gates) gate.release.resolve();
		}
	});

	it("moves a running native Cursor subagent to the background and reports it once through await", async () => {
		mockDiscovery(agents);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id!;
			const progress: AgentProgress = {
				index: 0,
				id,
				agent: "task",
				agentSource: "bundled",
				status: "running",
				task: "Inspect",
				recentTools: [],
				recentOutput: [],
				toolCount: 3,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 1,
			};
			options.onProgress?.(progress);
			started.resolve();
			await release.promise;
			progress.status = "completed";
			options.onProgress?.(progress);
			return taskResult(id, options.agent.name);
		});
		const delivered: string[] = [];
		const manager = deliveringManager(delivered);
		const session = createSession({ manager });
		const task = await createTaskToolForFixture(session);
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["task", task as unknown as AgentTool]]),
			toolSession: session,
		});
		try {
			const call = handlers.subagent({
				toolCallId: "native-child",
				subagentType: "task",
				prompt: "Inspect the workspace",
				readonly: false,
				runInBackground: false,
			});
			await started.promise;
			// Still a foreground call: nothing is listed as background work yet.
			expect(manager.getRunningJobs()).toEqual([]);
			expect(await handlers.forceBackgroundSubagent!("unknown-call")).toBe(false);
			expect(await handlers.forceBackgroundSubagent!("native-child")).toBe(true);

			const backgrounded = await call;
			if (!("backgrounded" in backgrounded))
				throw new Error(`expected backgrounded, got ${JSON.stringify(backgrounded)}`);
			expect(backgrounded.toolCallCount).toBe(3);
			expect(manager.getRunningJobs().map(job => job.id)).toEqual([backgrounded.agentId]);
			expect(await handlers.subagentAwait!({ agentId: backgrounded.agentId, timeoutMs: 0 })).toEqual({
				status: "running",
			});
			expect(await handlers.subagentAwait!({ agentId: "never-spawned", timeoutMs: 0 })).toEqual({
				status: "notFound",
			});

			const awaited = handlers.subagentAwait!({ agentId: backgrounded.agentId, timeoutMs: 5_000 });
			release.resolve();
			const completed = await awaited;
			expect(completed).toMatchObject({ status: "complete", toolCallCount: 3 });
			if (completed.status !== "complete") throw new Error("expected complete");
			expect(completed.finalMessage).toContain("output.");
			await manager.getJob(backgrounded.agentId)?.promise;
			// The await reported the result, so the job's own delivery must not repeat it.
			expect(manager.hasPendingDeliveries()).toBe(false);
			expect(delivered).toEqual([]);
		} finally {
			release.resolve();
		}
	});

	it("returns a native Cursor subagent's answer in the foreground and leaves no background job", async () => {
		mockDiscovery(agents);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const id = options.id!;
			options.onProgress?.({
				index: 0,
				id,
				agent: "task",
				agentSource: "bundled",
				status: "completed",
				task: "Inspect",
				recentTools: [],
				recentOutput: [],
				toolCount: 1,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 1,
			});
			return taskResult(id, options.agent.name);
		});
		const manager = createManager();
		const session = createSession({ manager });
		const task = await createTaskToolForFixture(session);
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["task", task as unknown as AgentTool]]),
			toolSession: session,
		});
		const result = await handlers.subagent({
			toolCallId: "foreground-child",
			subagentType: "task",
			prompt: "Inspect",
			readonly: false,
			runInBackground: false,
		});
		expect(result).toMatchObject({ toolCallCount: 1 });
		expect(result).not.toHaveProperty("backgrounded");
		expect(await handlers.forceBackgroundSubagent!("foreground-child")).toBe(false);
		await manager.waitForAll();
		expect(manager.getAllJobs()).toEqual([]);
		expect(manager.hasPendingDeliveries()).toBe(false);
	});

	it("answers a Cursor background subagent request at once and reports it once through await", async () => {
		mockDiscovery(agents);
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			await release.promise;
			// Like the real executor, a finished run flushes its completed progress before returning.
			options.onProgress?.({
				index: 0,
				id: options.id!,
				agent: "task",
				agentSource: "bundled",
				status: "completed",
				task: "Inspect in the background",
				recentTools: [],
				recentOutput: [],
				toolCount: 2,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 1,
			});
			return taskResult(options.id!, options.agent.name);
		});
		const delivered: string[] = [];
		const manager = deliveringManager(delivered);
		const session = createSession({ manager });
		const task = await createTaskToolForFixture(session);
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["task", task as unknown as AgentTool]]),
			toolSession: session,
		});
		try {
			// Answered while the run is still blocked: the caller never waits on it.
			const started = await handlers.subagent({
				toolCallId: "background-child",
				subagentType: "task",
				prompt: "Inspect in the background",
				readonly: false,
				runInBackground: true,
			});
			if (!("backgrounded" in started)) throw new Error(`expected backgrounded, got ${JSON.stringify(started)}`);
			expect(started).toMatchObject({ backgrounded: true, reason: "agent", toolCallCount: 0 });
			expect(manager.getRunningJobs().map(job => job.id)).toEqual([started.agentId]);
			expect(await handlers.forceBackgroundSubagent!("background-child")).toBe(false);

			const awaited = handlers.subagentAwait!({ agentId: started.agentId, timeoutMs: 5_000 });
			release.resolve();
			expect(await awaited).toMatchObject({ status: "complete", toolCallCount: 2 });
			await manager.getJob(started.agentId)?.promise;
			expect(manager.hasPendingDeliveries()).toBe(false);
			expect(delivered).toEqual([]);
		} finally {
			release.resolve();
		}
	});

	it("refuses a Cursor background subagent request at once when no job can run it", async () => {
		mockDiscovery(agents);
		const runs = vi.spyOn(executorModule, "runSubprocess");
		const session = createSession();
		const task = await createTaskToolForFixture(session);
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["task", task as unknown as AgentTool]]),
			toolSession: session,
		});
		const result = await handlers.subagent({
			toolCallId: "no-manager",
			subagentType: "task",
			prompt: "Inspect",
			readonly: false,
			runInBackground: true,
		});
		expect(result).toHaveProperty("error");
		expect(runs).not.toHaveBeenCalled();
	});

	it("reports a cancelled background subagent through await even while its run ignores the abort", async () => {
		mockDiscovery(agents);
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			// Deliberately ignores options.signal, like a run stuck in a tool call.
			await release.promise;
			return taskResult(options.id!, options.agent.name);
		});
		const manager = createManager();
		const session = createSession({ manager });
		const task = await createTaskToolForFixture(session);
		const handlers = new CursorExecHandlers({
			cwd: "/tmp",
			tools: new Map([["task", task as unknown as AgentTool]]),
			toolSession: session,
		});
		try {
			const started = await handlers.subagent({
				toolCallId: "cancelled-child",
				subagentType: "task",
				prompt: "Inspect",
				readonly: false,
				runInBackground: true,
			});
			if (!("backgrounded" in started)) throw new Error(`expected backgrounded, got ${JSON.stringify(started)}`);
			expect(manager.cancel(started.agentId)).toBe(true);
			expect(await handlers.subagentAwait!({ agentId: started.agentId, timeoutMs: 5_000 })).toEqual({
				status: "error",
				error: "Subagent was cancelled",
			});
		} finally {
			release.resolve();
		}
	});

	it("runs blocking items inline while non-blocking siblings spawn as jobs", async () => {
		mockDiscovery(agents);
		const gates = gateSpawns("ScoutOne", "WorkerOne");

		const manager = createManager();
		const tool = await createTool(manager);

		const executePromise = tool.execute("tc-mixed", batchItems("ScoutOne", "WorkerOne"));

		// Both spawns run concurrently: the async job is registered immediately,
		// the blocking scout gates the call's return.
		await gates.started();
		const workerJob = manager.getJob("WorkerOne");
		expect(workerJob).toBeDefined();
		expect(workerJob!.status).toBe("running");

		// Releasing only the scout settles the call; the worker keeps running.
		gates.finish("ScoutOne");
		const result = await executePromise;

		const text = taskText(result);
		expect(text).toContain('id="ScoutOne"');
		expect(text).toContain("ScoutOne output.");
		expect(text).toContain("Spawned 1 background agent");
		expect(text).toContain("- `WorkerOne` (job `WorkerOne`)");
		expect(text).not.toContain("WorkerOne output.");

		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutOne"]);
		expect(result.details?.async?.state).toBe("running");
		const progressById = new Map(result.details?.progress?.map(p => [p.id, p.status]));
		expect(progressById.get("ScoutOne")).toBe("completed");
		expect(progressById.get("WorkerOne")).toBe("running");
		expect(manager.getJob("WorkerOne")!.status).toBe("running");

		gates.finish("WorkerOne");
		await manager.getJob("WorkerOne")!.promise;
		expect(manager.getJob("WorkerOne")!.status).toBe("completed");
	});

	it("keeps inline results in post-return job updates and converges async state", async () => {
		mockDiscovery(agents);
		const gates = gateSpawns("ScoutTwo", "WorkerTwo");

		const manager = createManager();
		const tool = await createTool(manager);

		const updates: Array<{ text: string; details: TaskToolDetails }> = [];
		const executePromise = tool.execute("tc-mixed-settle", batchItems("ScoutTwo", "WorkerTwo"), undefined, update => {
			if (update.details) updates.push({ text: taskText(update), details: update.details });
		});

		await gates.started();

		// The async job settles BEFORE the blocking subset: the returned result
		// must already report the converged async state, not a stale "running".
		gates.finish("WorkerTwo");
		await manager.getJob("WorkerTwo")!.promise;
		gates.finish("ScoutTwo");
		const result = await executePromise;

		expect(result.details?.async?.state).toBe("completed");
		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutTwo"]);

		// The job's completion update carries the shared aggregate — inline
		// results included — never an empty-results skeleton, and exactly once.
		const completionUpdates = updates.filter(u => u.text.includes("Background task WorkerTwo complete."));
		expect(completionUpdates).toHaveLength(1);
	});

	it("keeps an all-blocking batch fully synchronous", async () => {
		mockDiscovery(agents);
		const executed: string[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			executed.push(options.id ?? "?");
			return taskResult(options.id ?? "?", options.agent.name);
		});

		const manager = createManager();
		const tool = await createTool(manager);

		const result = await tool.execute("tc-all-blocking", batchItems("ScoutA", "ScoutB", "scout"));

		expect(executed.sort()).toEqual(["ScoutA", "ScoutB"]);
		expect(result.details?.async).toBeUndefined();
		expect(result.details?.results.map(r => r.id).sort()).toEqual(["ScoutA", "ScoutB"]);
		expect(manager.getAllJobs()).toHaveLength(0);
	});

	it("returns inline results and reports the failure when async scheduling fails", async () => {
		mockDiscovery(agents);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options =>
			taskResult(options.id ?? "?", options.agent.name),
		);

		// A running non-queued filler job exhausts maxRunningJobs, so the
		// worker spawn's registration throws while the scout still runs inline.
		const filler = Promise.withResolvers<string>();
		const manager = createManager(1);
		manager.register("bash", "filler", () => filler.promise, { id: "filler" });

		const tool = await createTool(manager);
		const result = await tool.execute("tc-mixed-schedfail", batchItems("ScoutThree", "WorkerThree"));
		filler.resolve("done");

		const text = taskText(result);
		expect(text).toContain('id="ScoutThree"');
		expect(text).toContain("Failed to schedule 1 spawn");
		expect(text).toContain("WorkerThree");
		expect(result.details?.results.map(r => r.id)).toEqual(["ScoutThree"]);
		expect(result.details?.async?.state).toBe("failed");
		expect(manager.getJob("WorkerThree")).toBeUndefined();
	});
});
