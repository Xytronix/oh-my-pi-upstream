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
	callerToken: string | null;
}

let tmp: string;
let originalAgentDir: string;
let originalEnvToken: string | undefined;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remote-caller-"));
	originalAgentDir = getAgentDir();
	// An empty agent dir: no supervisor-connection.json fallback leaks in from the host.
	setAgentDir(path.join(tmp, "agent"));
	originalEnvToken = process.env.SUPERVISOR_CALLER_TOKEN;
	delete process.env.SUPERVISOR_CALLER_TOKEN;
});

afterEach(() => {
	setAgentDir(originalAgentDir);
	if (originalEnvToken === undefined) delete process.env.SUPERVISOR_CALLER_TOKEN;
	else process.env.SUPERVISOR_CALLER_TOKEN = originalEnvToken;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function remote(settings: Record<string, unknown>, calls: WireCall[], extra: Partial<ToolSession> = {}): RemoteTool {
	return new RemoteTool({
		settings: Settings.isolated({ supervisor: { mcpUrl: "https://supervisor.test/mcp" }, ...settings }),
		getAgentId: () => "Main",
		getSessionId: () => "sess_main",
		fetch: async (_url: unknown, init?: RequestInit) => {
			const request: { params: { name: string; arguments: Record<string, unknown> } } = JSON.parse(
				String(init?.body),
			);
			calls.push({ ...request.params, callerToken: new Headers(init?.headers).get("X-Supervisor-Caller-Token") });
			return Response.json({ result: { content: [{ type: "text", text: "{}" }] } });
		},
		...extra,
	} as unknown as ToolSession);
}

describe("remote caller identity on the Supervisor wire", () => {
	test("send the configured caller token as a header on every call", async () => {
		const tokenFile = path.join(tmp, "caller-token");
		fs.writeFileSync(tokenFile, "tok-laptop-1\n");
		const calls: WireCall[] = [];
		const tool = remote({ supervisor: { mcpUrl: "https://supervisor.test/mcp", callerTokenFile: tokenFile } }, calls);
		await tool.execute("jobs", { op: "jobs" });
		await tool.execute("status", { op: "status", to: "sub_a" });
		expect(calls.map(call => call.callerToken)).toEqual(["tok-laptop-1", "tok-laptop-1"]);
	});

	test("prefer SUPERVISOR_CALLER_TOKEN, else caller_token from supervisor-connection.json", async () => {
		fs.mkdirSync(getAgentDir(), { recursive: true });
		fs.writeFileSync(
			path.join(getAgentDir(), "supervisor-connection.json"),
			JSON.stringify({ caller_token: " tok-conn " }),
		);
		const calls: WireCall[] = [];
		const tool = remote({}, calls);
		await tool.execute("jobs", { op: "jobs" });
		process.env.SUPERVISOR_CALLER_TOKEN = "tok-env";
		await tool.execute("jobs", { op: "jobs" });
		expect(calls.map(call => call.callerToken)).toEqual(["tok-conn", "tok-env"]);
	});

	test("send no caller token header when none is configured", async () => {
		const calls: WireCall[] = [];
		await remote({}, calls).execute("jobs", { op: "jobs" });
		expect(calls).toHaveLength(1);
		expect(calls[0]!.callerToken).toBeNull();
	});
});

describe("remote caller model policy on launches", () => {
	const policySettings = {
		enabledModels: ["anthropic/claude-*", "openai/gpt-5.6"],
		modelPolicy: {
			mode: "enforce",
			models: { "anthropic/claude-opus-5-5": ["high", "medium"], "openai/gpt-5.6": [] },
			routes: { gateway: "bifrost/team-gateway/" },
			chainOnly: ["openai/gpt-5.6"],
		},
	};
	const expectedPolicy = {
		mode: "enforce",
		models: { "anthropic/claude-opus-5-5": ["medium", "high"], "openai/gpt-5.6": [] },
		routes: ["bifrost/team-gateway/"],
		chain_only: ["openai/gpt-5.6"],
		scope: ["anthropic/claude-*", "openai/gpt-5.6"],
	};

	test("attach the session's modelPolicy and enabledModels to a schedule", async () => {
		const calls: WireCall[] = [];
		await remote(policySettings, calls).execute("schedule", { op: "schedule", to: "sub_a", message: "next" });
		expect(calls[0]!.name).toBe("schedule");
		expect(calls[0]!.arguments.caller_model_policy).toEqual(expectedPolicy);
	});

	test("attach the policy, tools and max_cost to a spawn", async () => {
		let launched: Record<string, unknown> | undefined;
		const jobs = {
			restore: async () => {},
			ended: () => [],
			start: async (_owner: unknown, args: Record<string, unknown>) => {
				launched = args;
				return { job_id: "sub_new", status: "running" };
			},
		};
		await remote(policySettings, [], { getSupervisorJobs: () => jobs } as unknown as Partial<ToolSession>).execute(
			"spawn",
			{ op: "spawn", message: "build it", tools: ["read", "bash"], maxCost: "2.50" },
		);
		expect(launched?.caller_model_policy).toEqual(expectedPolicy);
		expect(launched?.tools).toEqual(["read", "bash"]);
		expect(launched?.max_cost).toBe("2.50");
	});

	test("send no caller_model_policy when the session has no policy or scope", async () => {
		const calls: WireCall[] = [];
		await remote({}, calls).execute("schedule", { op: "schedule", to: "sub_a", message: "next" });
		expect(calls[0]!.arguments).not.toHaveProperty("caller_model_policy");
	});
});
