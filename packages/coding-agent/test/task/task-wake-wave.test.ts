/**
 * A batch call's `wake: "all"` holds its background results until the last of
 * them settles, then delivers them together; an item's own `wake` overrides the
 * call's, and without `wake` every result delivers as it lands. The batch wire
 * schema advertises `wake` on items and at the call's top level, never in the
 * flat shape, and runtime validation rejects values other than "each"/"all".
 */
import { describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { toolWireSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { undeliveredJobs, waveHeld } from "@oh-my-pi/pi-coding-agent/async/job-control";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult, TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { isRecord } from "@oh-my-pi/pi-utils";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";
import { configureTaskRoleFixture, createTaskToolForFixture } from "../helpers/task-role-fixture";

describe("task wake waves", () => {
	const createManager = useJobManagers();

	/**
	 * Runs each of `params` as one call, all under one tool-call id (as a provider may reuse one), whose spawns
	 * finish when told; returns their deliveries.
	 */
	async function spawn(manager: AsyncJobManager, params: TaskParams | TaskParams[], ids: string[]) {
		mockDiscovery([testAgent()]);
		const gates = new Map(ids.map(id => [id, Promise.withResolvers<void>()]));
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async ({ id, agent }) => {
			await gates.get(id)!.promise;
			return taskResult(id, agent.name);
		});
		const delivered: string[] = [];
		manager.registerDeliverySink("Main", jobId => {
			delivered.push(jobId);
		});
		const session = taskSession({ "task.batch": true }, { asyncJobManager: manager, getAgentId: () => "Main" });
		const tool = await TaskTool.create(session);
		for (const call of [params].flat()) await tool.execute("tc-wave", call);
		const finish = async (id: string) => {
			gates.get(id)!.resolve();
			await manager.getJob(id)?.promise;
			await manager.drainDeliveries({ timeoutMs: 2_000 });
		};
		return { delivered, finish };
	}

	it("holds the call's results until the last settles, while an item's `each` delivers as it lands", async () => {
		const manager = createManager();
		const { delivered, finish } = await spawn(
			manager,
			{
				context: "ctx",
				wake: "all",
				tasks: [
					{ name: "First", task: "A." },
					{ name: "Second", task: "B." },
					{ name: "Solo", task: "C.", wake: "each" },
				],
			},
			["First", "Second", "Solo"],
		);
		await finish("First");
		await finish("Solo");
		expect(delivered).toEqual(["Solo"]);

		await finish("Second");
		expect(delivered).toEqual(["Solo", "First", "Second"]);
	});

	it("delivers every result as it lands without `wake`", async () => {
		const manager = createManager();
		const { delivered, finish } = await spawn(
			manager,
			{
				context: "ctx",
				tasks: [
					{ name: "First", task: "A." },
					{ name: "Second", task: "B." },
				],
			},
			["First", "Second"],
		);
		await finish("First");
		expect(delivered).toEqual(["First"]);
		await finish("Second");
		expect(delivered).toEqual(["First", "Second"]);
	});

	it("keeps the waves of two calls apart when they reuse a tool-call id", async () => {
		const manager = createManager();
		const { delivered, finish } = await spawn(
			manager,
			[
				{ context: "ctx", wake: "all", tasks: [{ name: "Early", task: "A." }] },
				{ context: "ctx", wake: "all", tasks: [{ name: "Later", task: "B." }] },
			],
			["Early", "Later"],
		);
		await finish("Early");
		expect(delivered).toEqual(["Early"]);
		await finish("Later");
		expect(delivered).toEqual(["Early", "Later"]);
	});

	function roleSession(manager?: AsyncJobManager, settings: Record<string, unknown> = { "task.batch": true }) {
		return configureTaskRoleFixture(
			taskSession(settings, { asyncJobManager: manager, getAgentId: () => (manager ? "ParentA" : null) }),
		);
	}

	function waitSession(manager: AsyncJobManager): ToolSession {
		return {
			cwd: "/tmp",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated({ "launch.enabled": false }),
			asyncJobManager: manager,
			getAgentId: () => "Main",
		} as ToolSession;
	}

	it("advertises wake on batch items and at the call top level, but never in the flat shape", async () => {
		mockDiscovery([testAgent()]);
		const properties = (tool: TaskTool): Record<string, unknown> => {
			const value = toolWireSchema(tool).properties;
			return isRecord(value) ? value : {};
		};
		const itemProperties = (tool: TaskTool): Record<string, unknown> => {
			const tasks = properties(tool).tasks;
			return isRecord(tasks) && isRecord(tasks.items) && isRecord(tasks.items.properties)
				? tasks.items.properties
				: {};
		};
		for (const isolation of [true, false]) {
			const batch = await createTaskToolForFixture(
				roleSession(undefined, { "task.batch": true, "task.isolation.enabled": isolation }),
			);
			expect(properties(batch).wake).toBeDefined();
			expect(itemProperties(batch).wake).toBeDefined();
			const flat = await createTaskToolForFixture(
				roleSession(undefined, { "task.batch": false, "task.isolation.enabled": isolation }),
			);
			expect(properties(flat).wake).toBeUndefined();
		}
	});

	it("rejects wake values other than each/all", async () => {
		mockDiscovery([testAgent()]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => taskResult(options.id ?? "?"));
		const tool = await createTaskToolForFixture(roleSession());
		const item = { name: "Alpha", task: "Do A." };
		for (const params of [
			// Call-level default.
			{ context: "Shared.", wake: "never", tasks: [item] },
			// Item-level override.
			{ context: "Shared.", tasks: [{ ...item, wake: "never" }] },
		]) {
			const result = await tool.execute("tc-bad-wake", params as unknown as TaskParams);
			expect(taskText(result)).toContain('Use "each" or "all"');
		}
	});

	it("groups every async job of a wake:all call under one wave key and says so in the spawn feedback", async () => {
		mockDiscovery([testAgent()]);
		const runs = new Map(["Alpha", "Beta"].map(id => [id, Promise.withResolvers<SingleResult>()]));
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => runs.get(options.id ?? "")!.promise);
		const manager = createManager();
		const tool = await createTaskToolForFixture(roleSession(manager));
		try {
			const result = await tool.execute("tc-wave", {
				context: "# Goal\nShared background.",
				wake: "all",
				tasks: [
					{ name: "Alpha", task: "Do A." },
					{ name: "Beta", task: "Do B." },
				],
			} as TaskParams);
			expect(result.isError).not.toBe(true);
			expect(taskText(result)).toContain("wave");
			const alpha = manager.getJob("Alpha");
			expect(alpha?.deliveryGroup).toStartWith("wave:");
			expect(manager.getJob("Beta")?.deliveryGroup).toBe(alpha?.deliveryGroup);
		} finally {
			for (const [id, run] of runs) run.resolve(taskResult(id));
		}
	});

	it("leaves the default item ungrouped when only another item opts into wake:all", async () => {
		mockDiscovery([testAgent()]);
		const runs = new Map(["Solo", "Waved"].map(id => [id, Promise.withResolvers<SingleResult>()]));
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(options => runs.get(options.id ?? "")!.promise);
		const manager = createManager();
		const deliveries: string[] = [];
		manager.registerDeliverySink("ParentA", jobId => {
			deliveries.push(jobId);
		});
		const tool = await createTaskToolForFixture(roleSession(manager));
		try {
			await tool.execute("tc-mixed-wake", {
				context: "# Goal\nShared background.",
				tasks: [
					{ name: "Solo", task: "Do A." },
					{ name: "Waved", task: "Do B.", wake: "all" },
				],
			} as TaskParams);
			// Per-item wake wins over the call default; the default item stays ungrouped.
			expect(manager.getJob("Solo")?.deliveryGroup).toBeUndefined();
			expect(manager.getJob("Waved")?.deliveryGroup).toStartWith("wave:");

			runs.get("Solo")!.resolve(taskResult("Solo"));
			await manager.getJob("Solo")?.promise;
			await manager.drainDeliveries({ timeoutMs: 2_000 });
			expect(deliveries).toEqual(["Solo"]);
		} finally {
			for (const [id, run] of runs) run.resolve(taskResult(id));
		}
	});

	it("undeliveredJobs skips a wave-held completion while reporting ungrouped ones", async () => {
		// No sink registered for "Main": every push dead-letters, so nothing is
		// consumed and the undelivered check never depends on delivery timing.
		const manager = createManager();
		const beta = Promise.withResolvers<string>();
		manager.register("task", "WaveAlpha", async () => "alpha done", {
			id: "wave-held-a",
			ownerId: "Main",
			deliveryGroup: "wave:tc-uj",
		});
		manager.register("task", "WaveBeta", () => beta.promise, {
			id: "wave-held-b",
			ownerId: "Main",
			deliveryGroup: "wave:tc-uj",
		});
		manager.register("bash", "SoloDone", async () => "solo done", { id: "solo-uj", ownerId: "Main" });

		await manager.getJob("wave-held-a")?.promise;
		await manager.getJob("solo-uj")?.promise;
		// Alpha settled while Beta runs, so its wave holds it; only the ungrouped job is undelivered.
		expect(waveHeld(manager.getJob("wave-held-a")!)).toBe(true);
		expect(undeliveredJobs(manager, "Main").map(job => job.id)).toEqual(["solo-uj"]);

		beta.resolve("beta done");
		await manager.getJob("wave-held-b")?.promise;
		// Wave released: both members now report as undelivered.
		expect(new Set(undeliveredJobs(manager, "Main").map(job => job.id))).toEqual(
			new Set(["wave-held-a", "wave-held-b", "solo-uj"]),
		);
	});

	it("a wait spanning wave members keeps blocking while the wave holds a settled member, then reports once", async () => {
		const manager = createManager();
		const alpha = Promise.withResolvers<string>();
		const beta = Promise.withResolvers<string>();
		for (const [id, run] of [
			["wait-wave-a", alpha],
			["wait-wave-b", beta],
		] as const) {
			manager.register("task", id, () => run.promise, { id, ownerId: "Main", deliveryGroup: "wave:tc-wait" });
		}
		let returned = false;
		const resultPromise = new WaitTool(waitSession(manager)).execute("tc-wait-1", {}).then(result => {
			returned = true;
			return result;
		});

		alpha.resolve("alpha done");
		await manager.getJob("wait-wave-a")?.promise;
		// A per-job leg would already have won the race by now; the hold window has not ended.
		for (let i = 0; i < 10; i++) await scheduler.yield();
		expect(returned).toBe(false);

		beta.resolve("beta done");
		const text = taskText(await resultPromise);
		expect(text).toContain("wait-wave-a");
		expect(text).toContain("wait-wave-b");
	});

	it("a wait spanning only ungrouped jobs still returns on the first settle", async () => {
		const manager = createManager();
		const alpha = Promise.withResolvers<string>();
		const beta = Promise.withResolvers<string>();
		manager.register("task", "Alpha", () => alpha.promise, { id: "wait-solo-a", ownerId: "Main" });
		manager.register("task", "Beta", () => beta.promise, { id: "wait-solo-b", ownerId: "Main" });

		const resultPromise = new WaitTool(waitSession(manager)).execute("tc-wait-2", {});
		alpha.resolve("alpha done");
		const result = await resultPromise;
		expect(taskText(result)).toContain("wait-solo-a");
		// Beta never settles here; the wait returned without it.
		expect(result.details?.outcome).not.toBe("elapsed");
	});
});
