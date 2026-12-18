import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { RemoteTool } from "@oh-my-pi/pi-coding-agent/tools/remote";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";

interface WireCall {
	name: string;
	arguments: Record<string, unknown>;
}

/** The capabilities report of a hub with keyed launches and separately named completion targets. */
const CURRENT_HUB = {
	protocolVersion: 1,
	operations: {
		run: { allowed: true, ready: true, idempotency_key: true },
		schedule: { allowed: true, ready: true, idempotency_key: true },
	},
	completion: { notify_on_completion: true, completion_target: true },
};

/** The original fork's report: the notification target travels in parent_agent_id. */
const FORK_HUB = {
	protocolVersion: 1,
	operations: {
		run: { allowed: true, ready: true, idempotency_key: true },
		schedule: { allowed: true, ready: true, idempotency_key: false },
	},
	completion: { notify_on_completion: true, callback_webhooks_configured: true },
};

let tmp: string;
let originalAgentDir: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remote-durable-"));
	originalAgentDir = getAgentDir();
	setAgentDir(path.join(tmp, "agent"));
});

afterEach(() => {
	setAgentDir(originalAgentDir);
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** `capabilities` undefined answers that call as an older hub does: an unknown tool. */
function harness(
	capabilities: Record<string, unknown> | undefined,
	receipt: Record<string, unknown> = { job_id: "sub_new", status: "running" },
	tracked = true,
	machines: Record<string, unknown> = {},
) {
	const calls: WireCall[] = [];
	const launches: { owner: Record<string, unknown>; args: Record<string, unknown>; workerResult?: string }[] = [];
	const ownedReport = JSON.stringify(BLOCKED);
	const tool = new RemoteTool({
		settings: Settings.isolated({ supervisor: { mcpUrl: "https://supervisor.test/mcp" } }),
		getAgentId: () => "Main",
		getSessionId: () => "sess_main",
		getSupervisorJobs: () => ({
			restore: async () => {},
			ended: () => [],
			tracks: () => tracked,
			start: async (
				owner: Record<string, unknown>,
				args: Record<string, unknown>,
				_signal?: AbortSignal,
				_resumeOrigin?: unknown,
				workerResult?: string,
			) => {
				launches.push({ owner, args, ...(workerResult ? { workerResult } : {}) });
				return receipt;
			},
			getRef: (id: string) => (id === "sub_owned" ? { id } : undefined),
			inspect: async (id: string) => ({ job_id: id, status: "done", report: ownedReport }),
			workerReport: async () => ({ mode: "status", state: "valid", value: BLOCKED }),
		}),
		fetch: async (_url: unknown, init?: RequestInit) => {
			const { params } = JSON.parse(String(init?.body)) as { params: WireCall };
			calls.push(params);
			if (params.name === "capabilities" && !capabilities)
				return Response.json({ error: { code: -32602, message: "tool 'capabilities' not found" } });
			const payload =
				params.name === "capabilities"
					? capabilities
					: params.name === "machines"
						? machines
						: { schedule_id: "sch_1", job_id: "sub_a" };
			return Response.json({ result: { content: [{ type: "text", text: JSON.stringify(payload) }] } });
		},
	} as unknown as ToolSession);
	const run = async (params: Record<string, unknown>) => {
		const result = await tool.execute(String(params.op), params as never);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		return { result, text };
	};
	return { calls, launches, run };
}

describe("remote idempotencyKey", () => {
	test("is refused without launching on a hub that reports no capabilities, never sent unkeyed", async () => {
		const { calls, launches, run } = harness(undefined);
		const { result, text } = await run({ op: "spawn", message: "build it", idempotencyKey: "build-1" });
		expect(result.isError).toBe(true);
		expect(text).toContain("No job was launched");
		expect(launches).toEqual([]);

		const scheduled = await run({ op: "schedule", to: "sub_a", message: "next", idempotencyKey: "next-1" });
		expect(scheduled.result.isError).toBe(true);
		expect(calls.some(call => call.name === "schedule")).toBe(false);
	});

	test("is refused on schedule when only run is keyed", async () => {
		const { calls, launches, run } = harness(FORK_HUB);
		await run({ op: "spawn", message: "build it", idempotencyKey: "build-1" });
		expect(launches[0]!.args.idempotency_key).toBe("build-1");

		const { result } = await run({ op: "schedule", to: "sub_a", message: "next", idempotencyKey: "next-1" });
		expect(result.isError).toBe(true);
		expect(calls.some(call => call.name === "schedule")).toBe(false);
	});

	test("a previously successful probe cannot authorize a launch after a hub or policy change", async () => {
		const hub = structuredClone(CURRENT_HUB);
		const { launches, run } = harness(hub);
		const spawn = (key: string) => run({ op: "spawn", message: "build it", idempotencyKey: key });
		await spawn("first");
		hub.operations.run.allowed = false;
		expect((await spawn("denied")).result.isError).toBe(true);
		hub.operations.run.allowed = true;
		hub.operations.run.ready = false;
		expect((await spawn("offline")).result.isError).toBe(true);
		hub.operations.run.ready = true;
		hub.protocolVersion = 2;
		expect((await spawn("unknown-protocol")).result.isError).toBe(true);
		expect(launches.map(launch => launch.args.idempotency_key)).toEqual(["first"]);
	});

	test("reports a replayed job that already ended as not delivered again", async () => {
		const { run } = harness(CURRENT_HUB, {
			job_id: "sub_old",
			status: "done",
			idempotency_key: "build-1",
			idempotent_replay: true,
		});
		const { result, text } = await run({ op: "spawn", message: "build it", idempotencyKey: "build-1" });
		expect(result.isError).toBeFalsy();
		expect(text).toContain("replayed");
		expect(text).toContain("not delivered again");
		expect(text).not.toContain("call `wait`");
	});

	test("reports a replayed job launched elsewhere as untracked", async () => {
		const { text } = await harness(
			CURRENT_HUB,
			{ job_id: "sub_other", status: "running", idempotent_replay: true },
			false,
		).run({ op: "spawn", message: "build it", idempotencyKey: "build-1" });
		expect(text).toContain("not tracked here");
	});
});

describe("remote completion notification", () => {
	test("names the target in completion_target and keeps the spawn's own lineage", async () => {
		const { launches, run } = harness(CURRENT_HUB);
		await run({ op: "spawn", message: "build it", notifyOnCompletion: true, parentAgentId: "agt_watcher" });
		expect(launches[0]!.owner).toMatchObject({ parentAgentId: "Main", parentSessionId: "sess_main" });
		expect(launches[0]!.args).toMatchObject({ notify_on_completion: true, completion_target: "agt_watcher" });
		expect(launches[0]!.args).not.toHaveProperty("parent_agent_id");
	});

	test("refuses a spawn on the original fork, whose target would replace the spawn's lineage", async () => {
		const { launches, run } = harness(FORK_HUB);
		const { result } = await run({
			op: "spawn",
			message: "build it",
			notifyOnCompletion: true,
			parentAgentId: "grok-callback",
		});
		expect(result.isError).toBe(true);
		expect(launches).toEqual([]);
	});

	test("sends a schedule's target as its parent_agent_id on the original fork", async () => {
		const { calls, run } = harness(FORK_HUB);
		await run({ op: "schedule", to: "sub_a", message: "next", notifyOnCompletion: true, parentAgentId: "agt_w" });
		const schedule = calls.find(call => call.name === "schedule");
		expect(schedule?.arguments).toMatchObject({ notify_on_completion: true, parent_agent_id: "agt_w" });
		expect(schedule?.arguments).not.toHaveProperty("completion_target");
	});

	test("refuses a target without the opt-in, and the opt-in without a target, before asking the hub", async () => {
		const { calls, launches, run } = harness(CURRENT_HUB);
		expect((await run({ op: "spawn", message: "x", parentAgentId: "agt_w" })).result.isError).toBe(true);
		expect((await run({ op: "spawn", message: "x", notifyOnCompletion: true })).result.isError).toBe(true);
		expect(launches).toEqual([]);
		expect(calls.some(call => call.name === "capabilities")).toBe(false);
	});

	test("refuses on a hub without completion notifications", async () => {
		const { launches, run } = harness({ protocolVersion: 1, operations: {}, completion: {} });
		const { result } = await run({ op: "spawn", message: "x", notifyOnCompletion: true, parentAgentId: "agt_w" });
		expect(result.isError).toBe(true);
		expect(launches).toEqual([]);
	});
});

const BLOCKED = {
	status: "blocked",
	summary: "The staging token is missing",
	evidence: ["deploy.log: 401 Unauthorized"],
	requestedActions: ["Ask the user for a staging token"],
};

describe("remote workerResult", () => {
	test("hands the mode to the owned launch with the task unchanged and says the report is checked", async () => {
		const { launches, run } = harness(CURRENT_HUB);
		const { result, text } = await run({ op: "spawn", message: "deploy staging", workerResult: "status" });
		expect(result.isError).toBeFalsy();
		expect(launches[0]).toMatchObject({ workerResult: "status", args: { prompt: "deploy staging" } });
		expect(text).toContain("checked against workerResult status");
		await run({ op: "spawn", message: "deploy staging" });
		expect(launches[1]!.workerResult).toBeUndefined();
	});

	test("does not claim a check for a replayed job launched elsewhere", async () => {
		const { text } = await harness(
			CURRENT_HUB,
			{ job_id: "sub_foreign", status: "running", idempotent_replay: true },
			false,
		).run({ op: "spawn", message: "deploy staging", workerResult: "status", idempotencyKey: "deploy-1" });
		expect(text).toContain("not checked as a worker report");
		expect(text).not.toContain("checked against workerResult");
	});

	test("is refused before launch on an agent backend and on any op but spawn", async () => {
		const vendor = { machines: [{ id: "devin", capabilities: { backend: {}, launch: { transport: "devin" } } }] };
		const { calls, launches, run } = harness(CURRENT_HUB, undefined, true, vendor);
		const onVendor = await run({ op: "spawn", message: "deploy", machine: "devin", workerResult: "status" });
		expect(onVendor.result.isError).toBe(true);
		expect(onVendor.text).toContain("No job was launched");
		const scheduled = await run({ op: "schedule", to: "sub_a", message: "next", workerResult: "lean4" });
		expect(scheduled.result.isError).toBe(true);
		expect(launches).toEqual([]);
		expect(calls.filter(call => call.name === "schedule" || call.name === "run")).toEqual([]);
	});

	test("leads an owned result with the labeled worker report and keeps it typed in details", async () => {
		const { run } = harness(CURRENT_HUB);
		const { result, text } = await run({ op: "result", to: "sub_owned" });
		expect(text.split("\n")[0]).toStartWith(
			"Worker report (workerResult status): valid · worker status blocked. The worker's own account below",
		);
		expect(result.details).toMatchObject({ workerReport: { state: "valid", value: BLOCKED } });
	});
});
