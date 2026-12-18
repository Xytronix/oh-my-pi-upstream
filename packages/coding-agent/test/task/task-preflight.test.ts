import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { callSessionTool } from "@oh-my-pi/pi-coding-agent/eval/js/tool-bridge";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { TaskParams } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { mockDiscovery, taskResult, taskSession, taskText, testAgent, useJobManagers } from "../helpers/Ucodingagen10";

const taskAgent = testAgent();

function createSession(options: {
	manager: AsyncJobManager;
	settings?: Record<string, unknown>;
	spawns?: string | boolean;
	cwd?: string;
}) {
	return taskSession(
		{ ...options.settings },
		{
			cwd: options.cwd ?? "/tmp",
			getSessionSpawns: () => options.spawns ?? "*",
			asyncJobManager: options.manager,
		},
	);
}

describe("task async preflight", () => {
	const manager = useJobManagers();

	it.each([
		{
			name: "Unknown",
			params: { agent: "missing", name: "Unknown", task: "Work." },
			expectation: 'Unknown agent "missing"',
		},
		{
			name: "Disabled",
			params: { agent: "task", name: "Disabled", task: "Work." },
			settings: { "task.disabledAgents": ["task"] },
			expectation: 'Agent "task" is disabled',
		},
		{
			name: "Disallowed",
			params: { agent: "task", name: "Disallowed", task: "Work." },
			spawns: "scout",
			expectation: "Cannot spawn 'task'",
		},
	])(
		"returns $name policy errors before registering an async job",
		async ({ name, params, settings, spawns, expectation }) => {
			mockDiscovery([taskAgent]);
			const jobs = manager();
			const tool = await TaskTool.create(createSession({ manager: jobs, settings, spawns }));

			const result = await tool.execute("preflight", params as TaskParams);

			expect(taskText(result)).toContain(expectation);
			expect(result.isError).toBe(true);
			expect(jobs.getJob(name)).toBeUndefined();
		},
	);

	it("keeps eval intent metadata out of native task validation without bypassing required task items", async () => {
		mockDiscovery([taskAgent]);
		const jobs = manager();
		const session = createSession({ manager: jobs, settings: { "task.batch": true } });
		const task = await TaskTool.create(session);
		// Tool registries erase each tool's concrete schema; execution still validates it.
		session.getToolByName = name => (name === "task" ? (task as unknown as AgentTool) : undefined);
		const args = {
			context: "Inspect the workspace.",
			tasks: [{ agent: "missing", name: "Inspect", task: "Read the files.", solutionSpace: "Read-only." }],
		};
		const result = await callSessionTool("task", args, { session });
		expect(result).toMatchObject({ hasError: true, text: expect.stringContaining('Unknown agent "missing"') });
		const invalid = await callSessionTool("task", { ...args, tasks: [], i: "Inspecting task input" }, { session });
		expect(invalid).toMatchObject({ hasError: true, text: expect.stringContaining("Missing `tasks`") });
		expect(jobs.getJob("Inspect")).toBeUndefined();
	});

	it("rejects invalid batches before dispatching", async () => {
		mockDiscovery([taskAgent]);
		const dispatch = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("unexpected"));
		const jobs = manager();
		const register = vi.spyOn(jobs, "register");
		const tool = await TaskTool.create(createSession({ manager: jobs, settings: { "task.batch": true } }));
		const result = await tool.execute("batch-preflight", {
			context: "Shared context.",
			tasks: [
				{ name: "Invalid", agent: "missing", task: "Invalid work." },
				{ name: "AlsoInvalid", agent: "also-missing", task: "More invalid work." },
				{ name: "Valid", agent: "task", task: "Valid work." },
			],
		});

		const text = taskText(result);
		expect(result.isError).toBe(true);
		expect(text).toContain('Task Invalid failed preflight: Unknown agent "missing"');
		expect(text).toContain('Task AlsoInvalid failed preflight: Unknown agent "also-missing"');
		expect(register).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});

	it.each([false, true])("treats a blank per-call model as omitted (batch=%s)", async batch => {
		mockDiscovery([{ ...taskAgent, blocking: true }]);
		const runSubprocess = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("BlankModel"));
		const tool = await TaskTool.create(createSession({ manager: manager(), settings: { "task.batch": batch } }));

		const result = await tool.execute(
			"blank-model",
			(batch
				? {
						context: "Shared context.",
						tasks: [{ name: "BlankModel", agent: "task", task: "Do work.", model: "" }],
					}
				: { name: "BlankModel", agent: "task", task: "Do work.", model: "" }) as TaskParams,
		);

		expect(result.isError).toBeFalsy();
		expect(runSubprocess).toHaveBeenCalledTimes(1);
		// A blank selector is absence: the task uses its configured model, not a per-call route.
		expect(runSubprocess.mock.calls[0]?.[0]?.perCallModelGrants).toBeUndefined();
	});

	it("names the searched agent directories, home-shortened, when the agent is unknown", async () => {
		const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-unknown-agent-"));
		try {
			const projectDir = path.join(home, "project");
			await fs.mkdir(path.join(projectDir, ".omp", "agents"), { recursive: true });
			vi.spyOn(os, "homedir").mockReturnValue(home);
			const tool = await TaskTool.create(createSession({ manager: manager(), cwd: projectDir }));

			const result = await tool.execute("unknown", {
				agent: "missing",
				name: "Unknown",
				task: "Work.",
			} as TaskParams);

			const text = taskText(result);
			// shortenPath renders home paths as portable `~/…` on every platform.
			expect(text).toContain("Searched: ~/project/.omp/agents");
			expect(text).not.toContain(home);
		} finally {
			await fs.rm(home, { recursive: true, force: true });
		}
	});

	it("routes a per-call model on a batch item into the spawn", async () => {
		// A blocking agent runs inline, so the spawn has happened when the call returns.
		mockDiscovery([{ ...taskAgent, blocking: true }]);
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("Router"));
		const jobs = manager();
		const tool = await TaskTool.create(createSession({ manager: jobs, settings: { "modelPolicy.select": "on" } }));
		const result = await tool.execute("per-call", {
			context: "Shared context",
			tasks: [{ name: "Router", task: "Do work", model: "p/requested:high" }],
		});
		expect(result.isError).not.toBe(true);
		expect(run.mock.calls[0]?.[0]?.modelOverride).toEqual(["p/requested:high"]);
		expect(run.mock.calls[0]?.[0]?.perCallModelGrants).toBeDefined();
	});

	it("rejects malformed per-call model before registering any asynchronous work", async () => {
		mockDiscovery([taskAgent]);
		const run = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue(taskResult("Unexpected"));
		const jobs = manager();
		const register = vi.spyOn(jobs, "register");
		const tool = await TaskTool.create(createSession({ manager: jobs, settings: { "modelPolicy.select": "on" } }));
		const result = await tool.execute("invalid-model", {
			context: "Shared context",
			tasks: [{ task: "Do work", model: ["p/requested", ""] }],
		});
		expect(result.isError).toBe(true);
		expect(register).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
	});
});
