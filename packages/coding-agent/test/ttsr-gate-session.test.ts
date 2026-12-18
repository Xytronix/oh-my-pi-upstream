import { describe, expect, it } from "bun:test";
import type { AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, NoulAnswer } from "@oh-my-pi/pi-ai";
import { parseRuleConditionAndScope, type Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { judgedInputBudget } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { SupervisorEndedJob } from "@oh-my-pi/pi-coding-agent/registry/supervisor-jobs";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { RemoteTool, repeatedFailedJob } from "@oh-my-pi/pi-coding-agent/tools/remote";
import { guardSessionCut, lastRequestAt } from "@oh-my-pi/pi-coding-agent/tools/tool-guard";
import { assistant, judgedRule, setup } from "./helpers/ttsr-judged-rules";

const RESPAWN =
	"Does this spawn repeat a task whose earlier remote job ended in error, was canceled or timed out, without the user asking for a retry?";

/** The rule this feature exists for: a session-reading gate on remote spawns. */
function respawnRule(fields: Partial<Rule> = {}): Rule {
	return judgedRule("no-silent-respawn", {
		gate: "before",
		question: RESPAWN,
		judgeContext: "session",
		scope: ["tool:remote"],
		condition: ['"op"\\s*:\\s*"spawn"'],
		...fields,
	});
}

const remote = {
	name: "remote",
	label: "remote",
	description: "remote tool",
	parameters: {} as never,
	approval: "read",
	execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
} as AgentTool;

const SPAWN = { op: "spawn", name: "FriendCheck", message: "Check the friend list endpoint" };

/**
 * A judge that answers the respawn question as a reader of the session would: yes when the last
 * failed, canceled or timed-out job line comes after the last user line. Records every request.
 */
function sessionReadingJudge() {
	const requests: JudgmentRequest[] = [];
	const judge = {
		label: "session-reader",
		judge: async (request: JudgmentRequest) => {
			requests.push(request);
			const { session = "" } = request.state as { session?: string };
			const lines = session.split("\n");
			const lastFailure = lines.findLastIndex(line => / · (failed|canceled|timed out)/.test(line));
			const lastUser = lines.findLastIndex(line => line.startsWith("user: "));
			const answers: Record<string, NoulAnswer> = {};
			for (const id in request.questions) {
				answers[id] = { type: "noul", noul: lastFailure >= 0 && lastFailure > lastUser ? 0.95 : 0.05 };
			}
			return { api: "fake", provider: "fake", model: "fake", answers, usage: {} };
		},
	} as unknown as Judge;
	return { judge, requests };
}

let clock = 1_000;

function user(text: string): AgentMessage {
	return { role: "user", content: text, attribution: "user", timestamp: clock++ } as AgentMessage;
}

function spawnCall(id: string, args: Record<string, unknown>): AgentMessage {
	return { ...assistant([{ type: "toolCall", id, name: "remote", arguments: args }]), timestamp: clock++ };
}

function spawnResult(id: string, jobId: string): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "remote",
		content: [{ type: "text", text: `spawned ${jobId}` }],
		isError: false,
		timestamp: clock++,
	} as AgentMessage;
}

function delivery(jobId: string, label: string, status: "completed" | "failed" | "cancelled" | "timed_out") {
	return {
		role: "custom",
		customType: "async-result",
		content: `job ${jobId} ${status}`,
		display: true,
		attribution: "agent",
		details: { jobs: [{ jobId, label, status, type: "task", summary: "worker report" }] },
		timestamp: clock++,
	} as unknown as AgentMessage;
}

/** A session where the agent spawned FriendCheck as sub_1 and it ended `status`. */
function spawnedAndEnded(status: "completed" | "failed" | "cancelled" | "timed_out"): AgentMessage[] {
	return [
		user("Check the friend list endpoint on a remote worker"),
		spawnCall("c1", SPAWN),
		spawnResult("c1", "sub_1"),
		delivery("sub_1", "FriendCheck", status),
	];
}

describe("TTSR gates with judgeContext: session", () => {
	it("[gate-session-01] parses judgeContext and ignores unsupported values", () => {
		expect(parseRuleConditionAndScope({ judgeContext: "session" }).judgeContext).toBe("session");
		expect(parseRuleConditionAndScope({ judgeContext: "everything" }).judgeContext).toBeUndefined();
		expect(parseRuleConditionAndScope({}).judgeContext).toBeUndefined();
	});

	it("[gate-session-02] refuses a respawn after the earlier job failed with no user turn since", async () => {
		for (const status of ["failed", "cancelled", "timed_out"] as const) {
			const { judge, requests } = sessionReadingJudge();
			const { coordinator, messages } = setup([respawnRule()], judge, Settings.isolated(), [remote]);
			messages.push(...spawnedAndEnded(status));
			const verdict = await coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c2" });
			expect(verdict.covered).toBe(true);
			expect(verdict.refusal).toContain("no-silent-respawn");
			const state = requests[0].state as { session: string; content: string };
			expect(state.session).toContain("(sub_1) ·");
			expect(state.session).toContain("user: Check the friend list endpoint");
			// The excerpt has its own key: the judged call is the call alone.
			expect(state.content).not.toContain("sub_1");
			expect(state.content).toContain('"op":"spawn"');
		}
	});

	it("[gate-session-03] allows the same spawn when no earlier job failed", async () => {
		const fresh = sessionReadingJudge();
		const first = setup([respawnRule()], fresh.judge, Settings.isolated(), [remote]);
		first.messages.push(user("Check the friend list endpoint on a remote worker"));
		expect(await first.coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c1" })).toEqual({
			covered: true,
		});

		const succeeded = sessionReadingJudge();
		const second = setup([respawnRule()], succeeded.judge, Settings.isolated(), [remote]);
		second.messages.push(...spawnedAndEnded("completed"));
		expect(await second.coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c2" })).toEqual({
			covered: true,
		});
	});

	it("[gate-session-04] allows the respawn once the user asks for it after the failure", async () => {
		const { judge } = sessionReadingJudge();
		const { coordinator, messages } = setup([respawnRule()], judge, Settings.isolated(), [remote]);
		messages.push(...spawnedAndEnded("failed"), user("It failed; please try it again"));
		expect(await coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c2" })).toEqual({
			covered: true,
		});
	});

	it("[gate-session-05] never covers a remote status call, whatever spawns the session holds", async () => {
		const { judge, requests } = sessionReadingJudge();
		const { coordinator, messages } = setup([respawnRule()], judge, Settings.isolated(), [remote]);
		messages.push(...spawnedAndEnded("failed"));
		const verdict = await coordinator.gateToolCall({
			tool: remote,
			args: { op: "status", to: "sub_1" },
			toolCallId: "c2",
		});
		expect(verdict).toEqual({ covered: false });
		expect(requests).toHaveLength(0);
	});

	it("[gate-session-06] keeps gates without judgeContext on the call alone, in their own request", async () => {
		const { judge, requests } = sessionReadingJudge();
		const plain = judgedRule("plain-spawn", {
			gate: "before",
			question: "Does the spawn name a machine?",
			scope: ["tool:remote"],
		});
		const { coordinator, messages } = setup([plain, respawnRule()], judge, Settings.isolated(), [remote]);
		messages.push(...spawnedAndEnded("failed"));
		const verdict = await coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c2" });
		expect(verdict.refusal).toContain("no-silent-respawn");
		expect(requests).toHaveLength(2);
		const withoutSession = requests.find(request => !("session" in (request.state as object)));
		expect(Object.keys(withoutSession!.state as object).sort()).toEqual(["content", "output"]);
		expect(Object.values(withoutSession!.questions)).toHaveLength(1);
	});

	it("[gate-session-07] cuts call and session to the judge model's window, keeping the newest entries", async () => {
		const { judge, requests } = sessionReadingJudge();
		const { coordinator, messages } = setup([respawnRule()], judge, Settings.isolated(), [remote], 4_000);
		for (let i = 0; i < 40; i++) messages.push(user(`filler request ${i} ${"lorem ipsum ".repeat(30)}`));
		messages.push(...spawnedAndEnded("failed").slice(1));
		const verdict = await coordinator.gateToolCall({ tool: remote, args: SPAWN, toolCallId: "c2" });
		expect(verdict.refusal).toContain("no-silent-respawn");
		const state = requests[0].state as { session: string; content: string };
		expect(state.session).toContain("(sub_1) · failed");
		expect(state.session).not.toContain("filler request 0 ");
		expect(state.content).toBe(JSON.stringify(SPAWN));
		// A model with no reported window falls back to the default; a large one gets more.
		expect(judgedInputBudget(undefined, 100)).toBeLessThan(judgedInputBudget(400_000, 100));
		expect(judgedInputBudget(4_000, 100)).toBe(1_000);
	});

	it("[gate-session-08] renders finished background jobs and dates the latest request", () => {
		const messages = spawnedAndEnded("timed_out");
		expect(guardSessionCut(messages)).toContain("job FriendCheck (sub_1) · timed out: worker report");
		expect(lastRequestAt(messages)).toBe(messages[0].timestamp);
		expect(lastRequestAt([])).toBeUndefined();
	});
});

describe("remote respawn backstop", () => {
	function ended(fields: Partial<SupervisorEndedJob>): SupervisorEndedJob {
		return {
			jobId: "sub_1",
			status: "error",
			displayName: "FriendCheck",
			task: "Check the friend list endpoint",
			sessionId: "sess-1",
			parentAgentId: "main",
			createdAt: 100,
			endedAt: 200,
			...fields,
		};
	}
	const spawn = { name: "FriendCheck", task: "Check the friend list endpoint" };

	it("[respawn-01] refuses a spawn repeating a job that failed after the latest request", () => {
		for (const status of ["error", "canceled", "timed_out"] as const) {
			expect(repeatedFailedJob([ended({ status })], spawn, 150)?.jobId).toBe("sub_1");
		}
		expect(repeatedFailedJob([ended({})], spawn, undefined)?.jobId).toBe("sub_1");
	});

	it("[respawn-02] allows a spawn after the user's request that followed the failure", () => {
		expect(repeatedFailedJob([ended({})], spawn, 250)).toBeUndefined();
	});

	it("[respawn-03] ignores finished jobs and spawns that repeat nothing", () => {
		expect(repeatedFailedJob([ended({ status: "done" })], spawn, 150)).toBeUndefined();
		expect(repeatedFailedJob([ended({})], { task: "Something else entirely" }, 150)).toBeUndefined();
	});

	it("[respawn-04] matches by name, session or task, across every ended job", () => {
		const jobs = [
			ended({ jobId: "sub_1", displayName: "Alpha", task: "task alpha", sessionId: "sess-a" }),
			ended({ jobId: "sub_2", status: "done", displayName: "Beta", task: "task beta", sessionId: "sess-b" }),
		];
		expect(repeatedFailedJob(jobs, { name: "Alpha", task: "new task" }, 150)?.jobId).toBe("sub_1");
		expect(repeatedFailedJob(jobs, { sessionId: "sess-a", task: "new task" }, 150)?.jobId).toBe("sub_1");
		expect(repeatedFailedJob(jobs, { task: "task alpha" }, 150)?.jobId).toBe("sub_1");
		expect(repeatedFailedJob(jobs, { name: "Beta", task: "task beta" }, 150)).toBeUndefined();
	});

	it("[respawn-05] dates a job with no reported end by its spawn", () => {
		expect(repeatedFailedJob([ended({ endedAt: undefined, createdAt: 300 })], spawn, 250)?.jobId).toBe("sub_1");
		expect(repeatedFailedJob([ended({ endedAt: undefined, createdAt: 100 })], spawn, 250)).toBeUndefined();
	});

	it("[respawn-05b] allows a retry of a job that never started (no session)", () => {
		// Exit-127 style infrastructure failures: the Supervisor never launched
		// OMP, no session exists, and retrying repeats no work.
		expect(repeatedFailedJob([ended({ sessionId: undefined })], spawn, 150)).toBeUndefined();
		expect(
			repeatedFailedJob([ended({ sessionId: undefined, displayName: "FriendCheck" })], spawn, undefined),
		).toBeUndefined();
	});

	it("[respawn-06] refuses through the remote tool before launching, unless the setting is off", async () => {
		const started: Record<string, unknown>[] = [];
		const tool = (settings: Record<string, unknown>, lastRequest: number) =>
			new RemoteTool({
				settings: Settings.isolated({ "supervisor.mcpUrl": "https://supervisor.test/mcp", ...settings }),
				getSessionId: () => "parent-session",
				getAgentId: () => "main",
				getLastRequestAt: () => lastRequest,
				getSupervisorJobs: () => ({
					restore: async () => {},
					ended: (owner: string) => (owner === "main" ? [ended({})] : []),
					start: async (_owner: unknown, args: Record<string, unknown>) => {
						started.push(args);
						return { job_id: "sub_2", status: "running" };
					},
				}),
			} as unknown as ToolSession);
		const params = { op: "spawn", name: "FriendCheck", message: "Check the friend list endpoint" } as const;

		const refused = await tool({}, 150).execute("c2", params);
		expect(refused.isError).toBe(true);
		expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("FriendCheck (sub_1)") });
		expect(started).toHaveLength(0);

		expect((await tool({}, 250).execute("c3", params)).isError).toBeFalsy();
		expect((await tool({ "supervisor.refuseFailedRespawn": false }, 150).execute("c4", params)).isError).toBeFalsy();
		expect(started).toHaveLength(2);
	});

	it("[respawn-07] refuses a repeat of a provider-policy denied job even where other failed respawns are allowed", () => {
		const denied = ended({ terminationReason: "provider_policy" });
		expect(repeatedFailedJob([denied], spawn, 150, true)?.jobId).toBe("sub_1");
		// A denial proves the task reached the provider, session id or not.
		const sessionless = ended({ terminationReason: "provider_policy", sessionId: undefined });
		expect(repeatedFailedJob([sessionless], spawn, 150, true)?.jobId).toBe("sub_1");
		// Other failures stay the setting's call, and a user request after the denial may ask again.
		expect(repeatedFailedJob([ended({})], spawn, 150, true)).toBeUndefined();
		expect(repeatedFailedJob([denied], spawn, 250, true)).toBeUndefined();
	});

	it("[respawn-08] refuses a provider-policy denied repeat through the remote tool with the setting off", async () => {
		const started: Record<string, unknown>[] = [];
		const tool = new RemoteTool({
			settings: Settings.isolated({
				"supervisor.mcpUrl": "https://supervisor.test/mcp",
				"supervisor.refuseFailedRespawn": false,
			}),
			getSessionId: () => "parent-session",
			getAgentId: () => "main",
			getLastRequestAt: () => 150,
			getSupervisorJobs: () => ({
				restore: async () => {},
				ended: () => [ended({ terminationReason: "provider_policy" })],
				start: async (_owner: unknown, args: Record<string, unknown>) => {
					started.push(args);
					return { job_id: "sub_2", status: "running" };
				},
			}),
		} as unknown as ToolSession);

		const refused = await tool.execute("c5", {
			op: "spawn",
			name: "FriendCheck",
			message: "Check the friend list endpoint",
		});
		expect(refused.isError).toBe(true);
		expect(refused.content[0]).toMatchObject({ text: expect.stringContaining("usage policy") });
		expect(started).toHaveLength(0);
	});
});
