import { describe, expect, test } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { REMOTE_EVENTS_MAX_CHARS } from "@oh-my-pi/pi-coding-agent/tools/details/remote";
import { RemoteTool, type RemoteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/remote";

interface SupervisorCall {
	name: string;
	arguments: Record<string, unknown>;
}

/** A remote tool whose Supervisor answers every call with `payload` as its text content and records it in `calls`. */
function remote(payload: unknown, extra: Partial<ToolSession> = {}, calls: SupervisorCall[] = []): RemoteTool {
	const text = typeof payload === "string" ? payload : JSON.stringify(payload);
	return new RemoteTool({
		settings: Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp" }),
		getAgentId: () => "Main",
		fetch: async (_url: unknown, init?: RequestInit) => {
			// The JSON-RPC envelope callSupervisorTool writes.
			const request: { params: SupervisorCall } = JSON.parse(String(init?.body));
			calls.push(request.params);
			return Response.json({ result: { content: [{ type: "text", text }] } });
		},
		...extra,
	} as unknown as ToolSession);
}

function resultText(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => block.text ?? "").join("\n");
}

describe("remote tool results", () => {
	test("answer the model with a compact summary and keep the payload in details", async () => {
		const payload = {
			jobs: [
				{ id: "sub_a", name: "Builder", status: "running", model_resolved: "bifrost/openai/gpt-5.6-luna" },
				{ id: "sub_b", status: "done" },
			],
		};
		const result = await remote(payload).execute("list", { op: "list" });
		const text = resultText(result);
		expect(text).toBe(["list · 2 jobs", "Builder (sub_a) running gpt-5.6-luna", "sub_b done"].join("\n"));
		expect(text).not.toContain("{");
		expect(result.details).toEqual({ op: "list", payload });
	});

	test("give the whole report once, without copying it into details", async () => {
		const report = Array.from({ length: 9 }, (_, index) => `finding ${index}`).join("\n");
		const result = await remote({ job_id: "sub_a", status: "done", report, elapsed_s: 90 }).execute("result", {
			op: "result",
			to: "sub_a",
		});
		expect(resultText(result)).toBe(`sub_a done ran 1m30s\n${report}`);
		expect(result.details?.payload).toEqual({ job_id: "sub_a", status: "done", elapsed_s: 90 });
		expect(result.details?.summary?.split("\n")).toHaveLength(6);
	});

	test.each(["status", "result"] as const)("tell the caller a provider policy denial is final on %s", async op => {
		const denied = { job_id: "sub_a", status: "error", termination_reason: "provider_policy", report: "Refused." };
		const text = resultText(await remote(denied).execute(op, { op, to: "sub_a" }));
		expect(text).toContain("provider policy refusal: final; do not resend this assignment");
		const timedOut = { job_id: "sub_a", status: "error", termination_reason: "timed_out", report: "Late." };
		expect(resultText(await remote(timedOut).execute(op, { op, to: "sub_a" }))).not.toContain("provider policy");
	});

	test("leave an events page raw: its frames are what the caller inspects", async () => {
		const page = { from_cursor: 0, next_cursor: 2, events: [{ cursor: 1, type: "agent_start" }] };
		const result = await remote(page).execute("events", { op: "events", to: "sub_a" });
		expect(resultText(result)).toBe(JSON.stringify(page));
		expect(result.details).toEqual({ op: "events", jobId: "sub_a" });
	});

	test("cap a long events page at whole frames and name where to resume", async () => {
		const events = Array.from({ length: 100 }, (_, index) => ({ cursor: index + 1, text: "x".repeat(500) }));
		const page = { from_cursor: 0, next_cursor: 101, events };
		const result = await remote(page).execute("events", { op: "events", to: "sub_a" });
		const [json, notice] = resultText(result).split("\n");
		const shown = JSON.parse(json!) as { next_cursor?: number; events: Array<{ cursor: number }> };
		const last = shown.events.at(-1)!.cursor;
		expect(json!.length).toBeLessThanOrEqual(REMOTE_EVENTS_MAX_CHARS + 100);
		expect(shown.events).toEqual(events.slice(0, last));
		expect(shown.next_cursor).toBeUndefined();
		expect(notice).toBe(
			`[Events page truncated: ${last} of 100 events shown. Continue with remote op:"events" to:"sub_a" after:${last}.]`,
		);
		expect(result.details).toEqual({ op: "events", jobId: "sub_a", payload: page });
	});

	test("pass non-JSON Supervisor text through unchanged", async () => {
		const result = await remote("queued behind sub_a").execute("schedule", {
			op: "schedule",
			to: "sub_a",
			message: "follow up",
		});
		expect(resultText(result)).toBe("queued behind sub_a");
		expect(result.details).toEqual({ op: "schedule", jobId: "sub_a" });
	});

	test("shows a pending quota recovery separately from ordinary retries without exposing provider details", async () => {
		const startedAtMs = Date.now();
		const result = await remote({
			job_id: "sub_a",
			status: "running",
			quota_recoveries: 1,
			retry_state: {
				attempt: 2,
				maxAttempts: 2,
				recoveryAttempt: 2,
				startedAtMs,
				delayMs: 60000,
				errorMessage: "private details",
			},
		}).execute("status", { op: "status", to: "sub_a" });
		expect(resultText(result)).toContain(`Quota recovery 2/2 at ${new Date(startedAtMs + 60000).toISOString()}`);
		expect(resultText(result)).toContain("quota_recoveries 1");
		expect(resultText(result)).not.toContain("private details");
	});

	test("keep the ids and outcome flags the model addresses later", async () => {
		const status = await remote({
			job_id: "sub_a",
			status: "running",
			model_resolved: "bifrost/openai/gpt-5.6-luna",
			session_id: "sess_42",
			steerable: true,
			scheduled: [{ schedule_id: "sch_1" }, { schedule_id: "sch_2" }],
		}).execute("status", { op: "status", to: "sub_a" });
		const statusText = resultText(status);
		for (const line of [
			"model bifrost/openai/gpt-5.6-luna",
			"session_id sess_42",
			"steerable true",
			"scheduled sch_1, sch_2",
		]) {
			expect(statusText.split("\n")).toContain(line);
		}

		const result = await remote({
			job_id: "sub_a",
			status: "error",
			report: "partial",
			truncated: true,
			exit_code: 137,
			termination_reason: "killed",
			capture_error: "pipe closed",
			files_changed: ["src/a.ts", "src/b.ts"],
		}).execute("result", { op: "result", to: "sub_a" });
		const resultLines = resultText(result).split("\n");
		for (const line of [
			"truncated: the Supervisor cut this report short",
			"exit_code 137",
			"termination_reason killed",
			"capture_error pipe closed",
			"files_changed src/a.ts, src/b.ts",
		]) {
			expect(resultLines).toContain(line);
		}

		const schedule = await remote({ job_id: "sub_a", schedule_id: "sch_3", child_job_id: "sub_b" }).execute(
			"schedule",
			{ op: "schedule", to: "sub_a", message: "follow up" },
		);
		expect(resultText(schedule).split("\n")).toContain("child_job_id sub_b");

		const list = await remote({
			jobs: [{ id: "sub_a", status: "done", session_id: "sess_1", cwd: "/srv/app" }],
			total: 20,
		}).execute("list", { op: "list", limit: 1 });
		const listLines = resultText(list).split("\n");
		expect(listLines[0]).toBe("list · 1 job · total 20");
		expect(listLines[1]).toBe("sub_a done · session_id sess_1 · cwd /srv/app");
	});

	test("never word a refused cancel or an undelivered steer as done", async () => {
		const cancel = await remote({ job_id: "sub_a", status: "done", canceled: false }).execute("cancel", {
			op: "cancel",
			to: "sub_a",
		});
		expect(resultText(cancel)).toBe("not canceled sub_a (already done)");
		const steer = await remote({ job_id: "sub_a", delivered: false }).execute("steer", {
			op: "steer",
			to: "sub_a",
			message: "stop",
		});
		expect(resultText(steer)).toBe("steered sub_a · not delivered");
	});

	test("tell only the interactive top level to end its turn; others wait", () => {
		const interactive = remote({}, { tuiTranscript: true }).description;
		expect(interactive).toContain("end your turn");
		expect(interactive).not.toContain("call `wait`: it blocks");
		const headless = remote({}).description;
		expect(headless).toContain("call `wait`: it blocks until a");
		expect(headless).not.toContain("end your turn.");
	});

	test("send each newer op to its own Supervisor tool with its arguments", async () => {
		const calls: SupervisorCall[] = [];
		const tool = remote({}, { getSessionId: () => "sess_main" }, calls);
		await tool.execute("jobs", { op: "jobs", limit: 5, offset: 10 });
		await tool.execute("sessions", { op: "sessions", query: "boot", cwd: "/tmp", limit: 3 });
		await tool.execute("session", { op: "session", sessionId: "sess_1", machine: "mac", limit: 4 });
		await tool.execute("agent", { op: "agent", to: "agt_1", includeHistory: true });
		await tool.execute("prompt", { op: "prompt", to: "agt_1", message: "hi", waitFor: "ack", waitSeconds: 30 });
		await tool.execute("message", { op: "message", to: "sub_a", message: "note", mode: "aside" });
		await tool.execute("list", { op: "list", query: "mac" });
		await tool.execute("machines", {
			op: "machines",
			machine: "devin",
			inventory: "playbooks",
			query: "deploy",
			limit: 2,
		});
		const source = { kind: "agent", from: "Main" };
		expect(calls).toEqual([
			{ name: "jobs", arguments: { limit: 5, offset: 10 } },
			{ name: "sessions", arguments: { query: "boot", cwd: "/tmp", limit: 3 } },
			{ name: "session", arguments: { session_id: "sess_1", max_chars: 8000, machine: "mac", max_messages: 4 } },
			{ name: "agent", arguments: { agent_id: "agt_1", include_history: true } },
			{
				name: "prompt",
				arguments: {
					agent_id: "agt_1",
					text: "hi",
					mode: "aside",
					from: "Main",
					source,
					sender_session_id: "sess_main",
					wait_for: "ack",
					wait_seconds: 30,
				},
			},
			{
				name: "message",
				arguments: {
					job_id: "sub_a",
					text: "note",
					source,
					mode: "aside",
					caller_root_session_id: "sess_main",
					caller_session_id: "sess_main",
				},
			},
			{ name: "agents", arguments: { query: "mac" } },
			{ name: "machines", arguments: { machine: "devin", inventory: "playbooks", query: "deploy", limit: 2 } },
		]);
	});

	test("keep a sub_ job off prompt so steering stays behind the owned-job guards", async () => {
		const calls: SupervisorCall[] = [];
		const result = await remote({}, {}, calls).execute("prompt", { op: "prompt", to: "sub_a", message: "hi" });
		expect(result.isError).toBe(true);
		expect(resultText(result)).toContain("use steer or message");
		expect(calls).toHaveLength(0);
	});

	test("extend a job's deadline by a new total or by an added span", async () => {
		const calls: SupervisorCall[] = [];
		const payload = { job_id: "sub_a", max_time: "8h", deadline: "2026-11-27T20:00:00Z" };
		const tool = remote(payload, {}, calls);
		const total = await tool.execute("extend", { op: "extend", to: "sub_a", maxTime: "8h" });
		await tool.execute("extend", { op: "extend", to: "sub_a", add: "2h" });
		expect(calls).toEqual([
			{ name: "extend", arguments: { job_id: "sub_a", max_time: "8h" } },
			{ name: "extend", arguments: { job_id: "sub_a", add: "2h" } },
		]);
		expect(total.isError).toBeFalsy();
		expect(resultText(total)).toBe("extended sub_a · max_time 8h · deadline 2026-11-27T20:00:00Z");
		expect(total.details).toEqual({ op: "extend", jobId: "sub_a", payload });
	});

	test("refuse an extend with both, neither, or a unitless limit before calling Supervisor", async () => {
		const calls: SupervisorCall[] = [];
		const tool = remote({}, {}, calls);
		const both = await tool.execute("extend", { op: "extend", to: "sub_a", maxTime: "8h", add: "2h" });
		const neither = await tool.execute("extend", { op: "extend", to: "sub_a" });
		const bare = await tool.execute("extend", { op: "extend", to: "sub_a", add: "90" });
		for (const result of [both, neither]) {
			expect(result.isError).toBe(true);
			expect(resultText(result)).toContain("exactly one of maxTime");
		}
		expect(bare.isError).toBe(true);
		expect(resultText(bare)).toContain('add must be an integer with ms, s, m or h (e.g. 30m, 2h), not "90"');
		expect(calls).toHaveLength(0);
	});

	test("wait for a Grok peer's answer as long as Supervisor does instead of timing out at 30 s", async () => {
		const calls: SupervisorCall[] = [];
		const answer = { agent_id: "grok-chief-of-staff", request_id: "ask_1", status: "answered", result: "filed JI-1" };
		// Record every deadline the call arms; Supervisor itself holds a Grok ask up to 120 s.
		const deadlines: number[] = [];
		const realSetTimeout = globalThis.setTimeout;
		const recordingSetTimeout = ((fn: () => void, ms?: number) => {
			deadlines.push(ms ?? 0);
			return realSetTimeout(fn, ms);
		}) as typeof setTimeout;
		globalThis.setTimeout = recordingSetTimeout;
		let result: AgentToolResult<RemoteToolDetails>;
		try {
			result = await remote(answer, {}, calls).execute("prompt", {
				op: "prompt",
				to: "grok-chief-of-staff",
				message: "file it",
			});
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
		expect(calls[0]?.arguments.wait_seconds).toBe(120);
		// The client deadline outlasts Supervisor's 120 s wait plus its 30 s webhook POST.
		expect(Math.max(...deadlines)).toBeGreaterThan(150_000);
		expect(result.isError).not.toBe(true);
		expect(resultText(result)).toContain("reply filed JI-1");
	});

	test("summarize jobs, saved sessions, agents and prompts with the ids used next", async () => {
		const jobs = await remote({
			jobs: [{ job_id: "sub_a", status: "done", machine: "mac", model: "bifrost/openai/gpt-5.6-luna" }],
			total: 40,
			next_offset: 1,
		}).execute("jobs", { op: "jobs", limit: 1 });
		expect(resultText(jobs).split("\n")).toEqual([
			"jobs · 1 job · total 40",
			"sub_a done gpt-5.6-luna · machine mac",
			"next_offset 1",
		]);

		const sessions = await remote({
			host: "controller",
			sessions: [
				{
					session_id: "sess_1",
					title: "Fix boot delay",
					model: "devin/swe-2",
					thinking: "max",
					cwd: "/tmp",
					mtime: "2026-11-23T00:21:03Z",
					snippet: "why does omp boot slowly",
				},
			],
		}).execute("sessions", { op: "sessions" });
		expect(resultText(sessions).split("\n")).toEqual([
			"sessions · 1 saved conversation · host controller",
			"session sess_1 · Fix boot delay · devin/swe-2 max · cwd /tmp · 2026-11-23T00:21:03Z",
			"  prompt why does omp boot slowly",
		]);

		const session = await remote({
			session_id: "sess_1",
			title: "Reply ok",
			machine: "controller",
			model: "devin/swe-2",
			thinking: "max",
			cwd: "/tmp",
			messages: [
				{ role: "user", text: "Reply with exactly: ok" },
				{ role: "assistant", text: "ok" },
			],
		}).execute("session", { op: "session", sessionId: "sess_1" });
		expect(resultText(session).split("\n")).toEqual([
			"session sess_1 · Reply ok · controller · devin/swe-2 max · cwd /tmp",
			"user: Reply with exactly: ok",
			"assistant: ok",
		]);

		const agent = await remote({
			agent: { agent_id: "agt_1", status: "live", source: "registered", transport: "poll", session_id: "sess_2" },
			queued: 0,
			acked: 1,
			history_length: 1,
			deliveries: [{ id: "dlv_1", mode: "aside", status: "acked", from: "Main", text: "hi", result: "hello" }],
		}).execute("agent", { op: "agent", to: "agt_1", includeHistory: true });
		const agentLines = resultText(agent).split("\n");
		for (const line of [
			"queued 0 · acked 1 · history 1",
			"session_id sess_2",
			"history dlv_1 aside acked · from Main · text hi · reply hello",
		]) {
			expect(agentLines).toContain(line);
		}

		const prompt = await remote({
			agent_id: "agt_1",
			delivery_id: "dlv_2",
			mode: "aside",
			status: "acked",
			delivered: true,
			session_id: "sess_2",
			result: "pong",
		}).execute("prompt", { op: "prompt", to: "agt_1", message: "ping", waitFor: "ack" });
		expect(resultText(prompt).split("\n")).toEqual([
			"prompted agt_1 · aside · acked",
			"reply pong",
			"delivery_id dlv_2",
			"session_id sess_2",
		]);
	});
});
