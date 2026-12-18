import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-catalog/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import * as modelResolver from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as structured from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { StructuredSubagentResult } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { parseWorkloadSpec, resolveWorkloadArgs } from "@oh-my-pi/pi-coding-agent/workload/spec";
import { runWorkload } from "@oh-my-pi/pi-coding-agent/workload/runner";

// Contract: the engine walks the planned waves, threads each step's output into
// the next step's templates, fans `for_each` out one execution per element, and
// applies `retries` / `on_failure` before deciding the run's exit status.
// Shell (`run`) steps need no model, so the whole engine is exercised here
// without a provider: a workload with no `prompt` step never creates a session.

const roots: string[] = [];

async function tempCwd(): Promise<string> {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workload-run-"));
	roots.push(root);
	return root;
}

afterAll(async () => {
	await Promise.all(roots.map(root => fs.rm(root, { recursive: true, force: true })));
});

async function run(yaml: string, options: { set?: string[]; cwd?: string; concurrency?: number } = {}) {
	const spec = parseWorkloadSpec(yaml, "/tmp/test.yml");
	const args = resolveWorkloadArgs(spec, options.set ?? []);
	const cwd = options.cwd ?? (await tempCwd());
	return runWorkload(spec, args, {
		cwd,
		settings: Settings.isolated(),
		...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
	});
}

const authStorages: AuthStorage[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const storage of authStorages.splice(0)) storage.close();
});

/** A workload session that touches no real session storage (no artifacts dir, so no ledger write). */
function stubWorkloadSession(): SessionManager {
	const sessionManager = {
		setSessionName: async () => {},
		appendCustomEntry: () => {},
		ensureOnDisk: async () => {},
		close: async () => {},
		getSessionFile: () => path.join(os.tmpdir(), "omp-workload-test-session.jsonl"),
		getSessionId: () => "workload-test",
		getArtifactsDir: () => null,
		getArtifactManager: () => null,
	} as unknown as SessionManager;
	vi.spyOn(SessionManager, "create").mockReturnValue(sessionManager);
	return sessionManager;
}

/**
 * Stub the session bootstrap a `prompt` step needs so the spawn path can be
 * driven without credentials: every spawn goes through the mocked
 * `runStructuredSubagent`, so nothing here is used for inference.
 */
async function stubSpawnEnvironment(execution: () => StructuredSubagentResult): Promise<{ spawns: () => number }> {
	const model = buildModel({
		id: "workload-test-model",
		name: "Workload Test Model",
		provider: "managed-primary",
		baseUrl: "http://127.0.0.1:8080/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	} as ModelSpec<Api>) as Model<Api>;
	stubWorkloadSession();
	const authStorage = await AuthStorage.create(":memory:");
	authStorages.push(authStorage);
	vi.spyOn(sdk, "discoverAuthStorage").mockResolvedValue(authStorage);
	vi.spyOn(ModelRegistry.prototype, "refresh").mockResolvedValue(undefined);
	vi.spyOn(ModelRegistry.prototype, "getAvailable").mockReturnValue([model]);
	vi.spyOn(modelResolver, "resolveModelFromSettings").mockReturnValue(model);
	const spy = vi.spyOn(structured, "runStructuredSubagent").mockImplementation(async () => execution());
	return { spawns: () => spy.mock.calls.length };
}

interface FakeJob {
	report: string;
	status?: string;
}

/** A Supervisor endpoint that finishes job N with `jobs[N]`, recording every `run` it accepts. */
function fakeSupervisor(jobs: FakeJob[]): { fetch: FetchImpl; runs: Record<string, unknown>[] } {
	const runs: Record<string, unknown>[] = [];
	const fetchImpl: FetchImpl = async (_input, init) => {
		const { params } = JSON.parse(String(init?.body)) as {
			params: { name: string; arguments: Record<string, unknown> };
		};
		const job = jobs[Number(String(params.arguments.job_id).slice("sub_test".length))];
		let payload: Record<string, unknown>;
		if (params.name === "machines") {
			payload = {
				machines: [
					{ id: "worker1", default: true },
					{
						id: "claude-code",
						capabilities: { backend: {}, launch: { transport: "claude-code", modes: ["new", "resume"] } },
					},
				],
			};
		} else if (params.name === "run") {
			payload = { job_id: `sub_test${runs.length}`, status: "running" };
			runs.push(params.arguments);
		} else if (params.name === "status" && job) {
			payload = { job_id: params.arguments.job_id, status: job.status ?? "done" };
		} else if (params.name === "result" && job) {
			const status = job.status ?? "done";
			payload = {
				job_id: params.arguments.job_id,
				status,
				exit_code: status === "done" ? 0 : 1,
				report: job.report,
				model_resolved: "remote/model",
				thinking: "high",
			};
		} else {
			throw new Error(`Unexpected Supervisor call ${params.name}`);
		}
		return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
	};
	return { fetch: fetchImpl, runs };
}

async function runDispatched(
	yaml: string,
	supervisor: { fetch: FetchImpl },
	env: Record<string, string>,
	settings: Record<string, unknown> = { "supervisor.mcpUrl": "http://supervisor.test/mcp" },
) {
	const spec = parseWorkloadSpec(yaml, "/tmp/test.yml");
	return runWorkload(spec, resolveWorkloadArgs(spec, []), {
		cwd: await tempCwd(),
		settings: Settings.isolated(settings),
		env: { OMP_WORKLOAD_SPAWN: "supervisor", ...env },
		supervisor: { fetch: supervisor.fetch, pollIntervalMs: 1 },
	});
}

describe("runWorkload with OMP_WORKLOAD_SPAWN=supervisor", () => {
	// Contract: each agent node becomes one linked Supervisor `run` on the
	// destination's credentials (never a local subagent), and its JSON output
	// is validated here, so a malformed answer goes through `retries`.
	it("dispatches agent steps as linked Supervisor jobs and validates their JSON output", async () => {
		stubWorkloadSession();
		const local = vi.spyOn(structured, "runStructuredSubagent");
		const credentials = vi.spyOn(sdk, "discoverAuthStorage");
		const supervisor = fakeSupervisor([
			{ report: "The branch looks clean." },
			{ report: '```json\n{"verdict": "clean"}\n```' },
		]);
		const result = await runDispatched(
			`
name: dispatch
steps:
  - id: review
    agent: reviewer
    model: "@review"
    effort: high
    prompt: "Review the branch"
    retries: 1
    output_schema:
      type: object
      required: [verdict]
      properties:
        verdict: { type: string, enum: [clean, blocking] }
  - id: gate
    needs: [review]
    run: ["test", "\${steps.review.output.verdict}", "=", "clean"]
`,
			supervisor,
			{
				OMP_WORKLOAD_SPAWN_MACHINE: "worker1",
				OMP_SUPERVISOR_ROOT_SESSION_ID: "root-1",
				OMP_SUPERVISOR_PARENT_SESSION_ID: "parent-1",
			},
			{ "supervisor.mcpUrl": "http://supervisor.test/mcp", modelRoles: { review: "anthropic/claude-fable-5-2" } },
		);
		expect(result.status).toBe("ok");
		const review = result.steps.find(step => step.id === "review");
		expect(review).toMatchObject({ status: "ok", attempts: 2, resolvedModel: "remote/model:high" });
		expect(result.steps.find(step => step.id === "gate")?.status).toBe("ok");
		expect(supervisor.runs).toHaveLength(2);
		expect(supervisor.runs[0]).toMatchObject({
			root_session_id: "root-1",
			parent_session_id: "parent-1",
			parent_agent_id: "Main",
			machine: "worker1",
			// The role resolves here, as a `remote` launch's does, with the step's effort on the id.
			model: "anthropic/claude-fable-5-2:high",
			steerable: true,
			// The in-process path has no deadline; the Supervisor default would cut a long step short.
			max_time: "4h",
			title: "Review",
		});
		expect(supervisor.runs[0]).not.toHaveProperty("thinking");
		expect(supervisor.runs[0]?.parent_tool_call_id).toBe("workload:workload-test:review");
		expect(supervisor.runs[1]?.parent_tool_call_id).toBe("workload:workload-test:review-retry1");
		const prompt = String(supervisor.runs[0]?.prompt);
		expect(prompt).toContain("You are the `reviewer` agent for step `review`");
		expect(prompt).toContain("Review the branch");
		expect(prompt).toContain('"verdict"');
		expect(local).not.toHaveBeenCalled();
		expect(credentials).not.toHaveBeenCalled();
	});

	it("links to the workload's own session without launch linkage, honors the step deadline override, and reports a failed job", async () => {
		stubWorkloadSession();
		const supervisor = fakeSupervisor([{ status: "error", report: "Request failed: usage limit reached" }]);
		const result = await runDispatched(
			`
name: failing
steps:
  - id: ask
    prompt: "do work"
`,
			supervisor,
			{ OMP_WORKLOAD_STEP_MAX_TIME: "90m" },
		);
		expect(result.status).toBe("failed");
		expect(result.steps[0]?.error).toBe(
			"Supervisor job sub_test0 ended error (exit 1): Request failed: usage limit reached",
		);
		expect(supervisor.runs[0]).toMatchObject({
			root_session_id: "workload-test",
			parent_session_id: "workload-test",
			parent_agent_id: "Main",
			max_time: "90m",
		});
		expect(supervisor.runs[0]).not.toHaveProperty("machine");
	});

	it("sends a role pick to a Claude Code machine as the session model id", async () => {
		stubWorkloadSession();
		const supervisor = fakeSupervisor([{ report: "done" }]);
		const result = await runDispatched(
			'name: cloud\nsteps:\n  - id: ask\n    prompt: hi\n    model: "@review"\n    effort: high\n',
			supervisor,
			{ OMP_WORKLOAD_SPAWN_MACHINE: "claude-code" },
			{ "supervisor.mcpUrl": "http://supervisor.test/mcp", modelRoles: { review: "anthropic/claude-fable-5-2" } },
		);
		expect(result.status).toBe("ok");
		expect(supervisor.runs[0]).toMatchObject({ machine: "claude-code", model: "claude-fable-5-2" });
		expect(supervisor.runs[0]).not.toHaveProperty("thinking");
	});

	it("refuses dispatch it cannot honor instead of running agent steps locally", async () => {
		const supervisor = fakeSupervisor([]);
		await expect(runDispatched("name: x\nsteps:\n  - id: a\n    prompt: hi\n", supervisor, {}, {})).rejects.toThrow(
			"OMP_WORKLOAD_SPAWN=supervisor needs supervisor.mcpUrl",
		);
		await expect(
			runDispatched("name: x\nsteps:\n  - id: a\n    prompt: hi\n    isolated: true\n", supervisor, {}),
		).rejects.toThrow('Step "a" is isolated');
		await expect(
			runDispatched("name: x\nsteps:\n  - id: a\n    prompt: hi\n", supervisor, { OMP_WORKLOAD_SPAWN: "remote" }),
		).rejects.toThrow("OMP_WORKLOAD_SPAWN=remote is not supported");
		expect(supervisor.runs).toHaveLength(0);
	});
});

describe("runWorkload", () => {
	it("threads one step's stdout into a later step's arguments", async () => {
		const result = await run(`
name: chain
args:
  who: { default: "world" }
steps:
  - id: greet
    run: ["echo", "hello \${args.who}"]
  - id: echo_back
    needs: [greet]
    run: ["echo", "saw: \${steps.greet.stdout}"]
`);
		expect(result.status).toBe("ok");
		expect(result.steps.map(step => step.id)).toEqual(["greet", "echo_back"]);
		expect(result.steps.every(step => step.kind === "shell")).toBe(true);
		// No prompt step, so no session and no ledger were created.
		expect(result.sessionFile).toBeUndefined();
	});

	it("exposes exit_code and treats a non-zero shell step as a failure", async () => {
		const result = await run(`
name: gate
steps:
  - id: fails
    run: ["false"]
    on_failure: continue
  - id: report
    needs: [fails]
    run: ["echo", "code=\${steps.fails.exit_code}"]
`);
		expect(result.status).toBe("failed");
		const failed = result.steps.find(step => step.id === "fails");
		expect(failed?.status).toBe("failed");
		expect(failed?.error).toMatch(/exit 1/);
		// `continue` keeps the run going, but a dependent of a failed step is
		// still skipped: its inputs never materialized.
		const report = result.steps.find(step => step.id === "report");
		expect(report?.status).toBe("skipped");
		expect(report?.skipReason).toMatch(/needs "fails"/);
	});

	it("fans a for_each step out over a JSON list produced by an earlier step", async () => {
		const cwd = await tempCwd();
		const result = await run(
			`
name: fanout
steps:
  - id: list
    run: ["echo", "[\\"alpha\\",\\"beta\\",\\"gamma\\"]"]
  - id: touch_each
    needs: [list]
    for_each: "\${steps.list.output}"
    concurrency: 2
    run: ["touch", "\${item}-\${item_index}.txt"]
`,
			{ cwd },
		);
		expect(result.status).toBe("ok");
		const fan = result.steps.find(step => step.id === "touch_each");
		expect(fan?.items).toBe(3);
		expect((await fs.readdir(cwd)).sort()).toEqual(["alpha-0.txt", "beta-1.txt", "gamma-2.txt"]);
	});

	it("fails the whole fan-out step when one item fails, naming the count", async () => {
		const result = await run(`
name: partial
steps:
  - id: list
    run: ["echo", "[\\"ok\\",\\"\\"]"]
  - id: check
    needs: [list]
    for_each: "\${steps.list.output}"
    run: ["test", "-n", "\${item}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps.find(step => step.id === "check")?.error).toMatch(/1\/2 items failed/);
	});

	it("retries a failing step up to its retry budget", async () => {
		const result = await run(`
name: retry
steps:
  - id: doomed
    run: ["false"]
    retries: 2
`);
		expect(result.status).toBe("failed");
		expect(result.steps[0]?.attempts).toBe(3);
	});

	it("aborts downstream waves on failure but lets independent branches finish", async () => {
		const cwd = await tempCwd();
		const result = await run(
			`
name: abort
steps:
  - id: broken
    run: ["false"]
  - id: sibling
    run: ["touch", "sibling.txt"]
  - id: downstream
    needs: [broken]
    run: ["touch", "downstream.txt"]
`,
			{ cwd },
		);
		expect(result.status).toBe("failed");
		// Same wave as the failure: it was already launched, so it completes.
		expect(result.steps.find(step => step.id === "sibling")?.status).toBe("ok");
		const downstream = result.steps.find(step => step.id === "downstream");
		expect(downstream?.status).toBe("skipped");
		expect(downstream?.skipReason).toMatch(/on_failure: abort/);
		expect(await fs.readdir(cwd)).toEqual(["sibling.txt"]);
	});

	it("reports a for_each expression that is not a list instead of spawning", async () => {
		const result = await run(`
name: badfan
steps:
  - id: text
    run: ["echo", "not a list"]
  - id: fan
    needs: [text]
    for_each: "\${steps.text.output}"
    run: ["echo", "\${item}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps.find(step => step.id === "fan")?.error).toMatch(/fan-out needs a list/);
	});

	it("reports an unknown template reference as a step failure, not a crash", async () => {
		const result = await run(`
name: badref
steps:
  - id: oops
    run: ["echo", "\${args.nope}"]
`);
		expect(result.status).toBe("failed");
		expect(result.steps[0]?.error).toMatch(/args\.nope/);
	});

	it("records a shell step whose spawn never starts as a failed attempt, honoring retries", async () => {
		// A missing executable makes `Bun.spawn` throw rather than hand back a
		// child, which must not bypass the retry / on_failure path.
		const result = await run(`
name: ghost
steps:
  - id: missing
    run: ["./omp-workload-no-such-binary"]
    retries: 1
  - id: after
    needs: [missing]
    run: ["echo", "unreachable"]
`);
		expect(result.status).toBe("failed");
		const missing = result.steps.find(step => step.id === "missing");
		expect(missing?.status).toBe("failed");
		expect(missing?.attempts).toBe(2);
		expect(missing?.error).toMatch(/spawn failed:.*omp-workload-no-such-binary/);
		expect(result.steps.find(step => step.id === "after")?.status).toBe("skipped");
	});

	it("terminates a running shell step when the run is aborted, without retrying it", async () => {
		const spec = parseWorkloadSpec(
			`
name: cancel
steps:
  - id: slow
    run: ["sleep", "30"]
    retries: 2
`,
			"/tmp/test.yml",
		);
		const controller = new AbortController();
		const started = Date.now();
		const pending = runWorkload(spec, resolveWorkloadArgs(spec, []), {
			cwd: await tempCwd(),
			signal: controller.signal,
		});
		setTimeout(() => controller.abort(), 100);
		const result = await pending;
		expect(Date.now() - started).toBeLessThan(10_000);
		expect(result.status).toBe("failed");
		const slow = result.steps.find(step => step.id === "slow");
		expect(slow?.attempts).toBe(1);
		expect(slow?.error).toBe("aborted");
	});

	it("fails a prompt step whose subagent reports an error with exit code 0", async () => {
		// `runStructuredSubagent` attaches capture/merge failures to
		// `result.error` while the subagent itself exited 0; that is a failed
		// step, not a silent success.
		const { spawns } = await stubSpawnEnvironment(
			() =>
				({
					result: {
						index: 0,
						id: "ask",
						agent: "task",
						agentSource: "bundled",
						task: "do work",
						exitCode: 0,
						output: "partial work",
						stderr: "",
						truncated: false,
						durationMs: 1,
						error: "isolated changes could not be captured",
					},
					policy: {},
					mergeSummary: "",
					changesApplied: null,
					artifactsDir: os.tmpdir(),
					temporaryArtifacts: true,
				}) as unknown as StructuredSubagentResult,
		);
		const result = await run(`
name: capture
steps:
  - id: ask
    prompt: "do work"
    model: managed-primary/workload-test-model
    effort: xhigh
    retries: 1
  - id: gate
    needs: [ask]
    run: ["echo", "unreachable"]
`);
		expect(result.status).toBe("failed");
		const ask = result.steps.find(step => step.id === "ask");
		expect(ask?.status).toBe("failed");
		expect(ask?.error).toBe("isolated changes could not be captured");
		// Retried once, so the error went through the same policy path a
		// non-zero exit does.
		expect(ask?.attempts).toBe(2);
		expect(spawns()).toBe(2);
		expect(structured.runStructuredSubagent).toHaveBeenCalledWith(
			expect.objectContaining({ model: "managed-primary/workload-test-model", effort: "xhigh" }),
		);
		expect(result.steps.find(step => step.id === "gate")?.status).toBe("skipped");
	});
});
