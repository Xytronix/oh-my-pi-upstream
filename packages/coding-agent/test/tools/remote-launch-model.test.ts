import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSupervisorLaunchModel } from "@oh-my-pi/pi-coding-agent/registry/supervisor-launch-model";
import { getPerCallModelAdvertisement, renderModelMenu } from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { resolvePerCallModel } from "@oh-my-pi/pi-coding-agent/task/per-call-model";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { RemoteTool } from "@oh-my-pi/pi-coding-agent/tools/remote";
import { getAgentDir, getLogsDir, setAgentDir } from "@oh-my-pi/pi-utils";

/** A follower's catalog: the policy's canonical ids are reached through the gateway route. */
const catalog: Model<Api>[] = [
	"bifrost/team-gateway/anthropic/claude-opus-5-5",
	"bifrost/team-gateway/devin/swe-2-1",
	"openai/gpt-z",
].map(id => {
	const slash = id.lastIndexOf("/");
	return createMockModel({ provider: id.slice(0, slash), id: id.slice(slash + 1) });
});
const all = [
	...catalog,
	createMockModel({ provider: "openai", id: "unauthenticated" }),
	{ ...createMockModel({ provider: "openai", id: "paint" }), kind: "image" as const },
];
const registry = {
	getAll: () => all,
	getAvailable: () => catalog,
	awaitBackgroundRefresh: async () => {},
	isBackgroundRefreshPending: () => false,
} as unknown as ModelRegistry;

const machines = [
	{ id: "worker1", default: true, capabilities: { launch: { transport: "ssh-rpc", modes: ["new", "resume"] } } },
	{
		id: "claude-code",
		capabilities: { launch: { transport: "claude-code", modes: ["new", "resume", "steer"] }, backend: {} },
	},
	{ id: "codex-cloud", capabilities: { launch: { transport: "codex-cloud", modes: ["new"] }, backend: {} } },
	{ id: "devin", capabilities: { launch: { transport: "devin", modes: ["new", "resume", "steer"] }, backend: {} } },
];

function settings(mode: "report" | "enforce") {
	return Settings.isolated({
		"supervisor.mcpUrl": "https://supervisor.test/mcp",
		modelRoles: {
			task: "anthropic/claude-opus-5-5:medium",
			smol: "devin/swe-2-1:max",
			default: "devin/swe-2-1:max",
			worker: "bifrost/team-gateway/openai-codex/gpt-6.3-astra:medium",
		},
		retry: {
			fallbackChains: {
				task: ["devin/swe-2-1:max"],
				worker: ["bifrost/team-gateway/openai-codex/backup", "unknown/ungranted", "openai/paint"],
			},
		},
		modelPolicy: {
			mode,
			select: "on",
			routes: { gateway: "bifrost/team-gateway/" },
			models: {
				"anthropic/claude-opus-5-5": ["medium", "high"],
				"devin/swe-2-1": ["max"],
				"openai/unauthenticated": ["high"],
				"openai/unlisted": ["high"],
				"openai/paint": [],
				"openai-codex/gpt-6.3-astra": ["medium", "high"],
				"openai-codex/backup": [],
				"openai-codex/default-only": [],
				"openai-codex/voice": [],
			},
			chainOnly: ["openai-codex/backup"],
			kinds: { "openai-codex/voice": "tts" },
		},
	});
}

let tmp: string;
let originalAgentDir: string;
beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "remote-launch-"));
	originalAgentDir = getAgentDir();
	setAgentDir(path.join(tmp, "agent"));
});
afterEach(() => {
	setAgentDir(originalAgentDir);
	fs.rmSync(tmp, { recursive: true, force: true });
});

async function spawn(mode: "report" | "enforce", params: Record<string, unknown>) {
	let launched: Record<string, unknown> | undefined;
	const tool = new RemoteTool({
		settings: settings(mode),
		modelRegistry: registry,
		getAgentId: () => "Main",
		getSessionId: () => "sess_main",
		getSupervisorJobs: () => ({
			restore: async () => {},
			ended: () => [],
			start: async (_owner: unknown, args: Record<string, unknown>) => {
				launched = args;
				return { job_id: "sub_new", status: "running" };
			},
		}),
		fetch: async () => Response.json({ result: { content: [{ type: "text", text: JSON.stringify({ machines }) }] } }),
	} as unknown as ToolSession);
	const result = await tool.execute("spawn", { op: "spawn", message: "do it", ...params });
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	return { result, text, launched, tool };
}

describe("remote spawn models resolve like task per-call models", () => {
	test("an omp host gets the task tool's default worker model, its chain and canonical ids", async () => {
		const { launched } = await spawn("enforce", {});
		expect(launched?.model).toBe("anthropic/claude-opus-5-5:medium");
		expect(launched?.fallback).toBe("devin/swe-2-1:max");
	});

	test("role selectors resolve here, with and without :effort", async () => {
		expect((await spawn("enforce", { model: "@smol" })).launched?.model).toBe("devin/swe-2-1:max");
		expect((await spawn("enforce", { model: "@task:high" })).launched?.model).toBe("anthropic/claude-opus-5-5:high");
		expect((await spawn("enforce", { model: "@task", thinking: "high" })).launched?.model).toBe(
			"anthropic/claude-opus-5-5:high",
		);
		const refused = await spawn("enforce", { model: "@smol:low" });
		expect(refused.result.isError).toBe(true);
		expect(refused.launched).toBeUndefined();
	});

	test("none pins a role instead of forwarding its inherited chain", async () => {
		const { launched } = await spawn("enforce", { model: "@task:high", fallback: "none" });
		expect(launched).toMatchObject({ model: "anthropic/claude-opus-5-5:high", fallback: "none" });
	});

	test("exact ids go out as the policy's canonical id, whichever route this host names", async () => {
		expect((await spawn("enforce", { model: "anthropic/claude-opus-5-5:high" })).launched?.model).toBe(
			"anthropic/claude-opus-5-5:high",
		);
		// This host's gateway route is not the destination's: the canonical id is.
		expect(
			(await spawn("enforce", { model: "bifrost/team-gateway/anthropic/claude-opus-5-5:high" })).launched?.model,
		).toBe("anthropic/claude-opus-5-5:high");
	});

	test("an unavailable, unlisted or entirely absent provider's model reaches the destination by policy id", async () => {
		for (const id of ["openai/unauthenticated", "openai/unlisted", "openai-codex/gpt-6.3-astra"]) {
			const { launched } = await spawn("enforce", { model: `bifrost/team-gateway/${id}:high` });
			expect(launched?.model).toBe(`${id}:high`);
		}
		const { launched } = await spawn("enforce", { model: "openai-codex/gpt-6.3-astra", thinking: "medium" });
		expect(launched?.model).toBe("openai-codex/gpt-6.3-astra:medium");
	});

	test("a destination-only role keeps its override, inherited chain and implicit default", async () => {
		const { launched } = await spawn("enforce", { model: "@worker:high" });
		expect(launched?.model).toBe("openai-codex/gpt-6.3-astra:high");
		expect(launched?.fallback).toBe("openai-codex/backup");
		const implicit = await resolveSupervisorLaunchModel(
			{ settings: settings("enforce"), modelRegistry: registry },
			{ kind: "omp" },
			{ defaultModel: true, agent: { name: "worker", source: "bundled", model: ["@worker"] } },
		);
		expect(implicit.model).toBe("openai-codex/gpt-6.3-astra:medium");
		expect(implicit.fallback).toBe("openai-codex/backup");
	});

	test("task and eval still need the same model locally", async () => {
		for (const caller of ["task", "eval"] as const) {
			await expect(
				resolvePerCallModel({
					caller,
					selector: "openai-codex/gpt-6.3-astra:high",
					grants: { settings: settings("enforce"), agentName: "task" },
					modelRegistry: registry,
					log: false,
					fail: message => {
						throw new Error(message);
					},
				}),
			).rejects.toThrow("No available model matches");
		}
	});

	test("policy and chat checks still refuse destination-only picks before launch", async () => {
		const defaulted = await spawn("enforce", { model: "openai-codex/default-only" });
		expect(defaulted.launched?.model).toBe("openai-codex/default-only");
		for (const [model, thinking, reason] of [
			["openai-codex/gpt-6.3-astra:low", undefined, "effort low is not allowed"],
			["openai-codex/gpt-6.3-astra", "low", "effort low is not allowed"],
			["openai-codex/default-only:high", undefined, "runs only at its default effort"],
			["openai-codex/not-granted", undefined, "not in modelPolicy.models"],
			["openai-codex/backup", undefined, "is chain-only in modelPolicy"],
			["bifrost/team-gateway/openai-codex/voice", undefined, "is a tts model in modelPolicy"],
			["openai/paint", undefined, "is a image model"],
		] as const) {
			const refused = await spawn("enforce", { model, thinking });
			expect(refused.launched).toBeUndefined();
			expect(refused.text).toContain(reason);
		}
	});

	test("without a registry, exact remote selectors are still checked and reported", async () => {
		const launch = (mode: "enforce" | "report", model: string) =>
			resolveSupervisorLaunchModel({ settings: settings(mode) }, { kind: "omp" }, { model, defaultModel: false });
		await expect(launch("enforce", "openai-codex/gpt-6.3-astra:low")).rejects.toThrow("effort low is not allowed");
		const reported = await launch("report", "openai-codex/not-granted");
		expect(reported.model).toBe("openai-codex/not-granted");
		expect(reported.reports[0]).toContain("not in modelPolicy.models");
	});

	test("an id outside modelPolicy.models is refused in enforce and runs, logged, in report", async () => {
		const refused = await spawn("enforce", { model: "openai/gpt-z" });
		expect(refused.result.isError).toBe(true);
		expect(refused.text).toContain("not in modelPolicy.models");
		expect(refused.launched).toBeUndefined();

		const reported = await spawn("report", { model: "openai/gpt-z" });
		expect(reported.launched?.model).toBe("openai/gpt-z");
		expect(reported.text).toContain("Model policy (report mode)");
		const log = fs.readFileSync(path.join(getLogsDir(), "model-policy.jsonl"), "utf8");
		const records = log
			.trim()
			.split("\n")
			.map(line => JSON.parse(line));
		expect(records.at(-1)).toMatchObject({ path: "supervisor", model: "openai/gpt-z", action: "reported" });
	});

	test("claude-code takes the menu's Anthropic models under their session ids and refuses others", async () => {
		const defaulted = await spawn("enforce", { machine: "claude-code" });
		expect(defaulted.launched?.model).toBe("claude-opus-5-5");
		expect(defaulted.launched).not.toHaveProperty("thinking");
		expect((await spawn("enforce", { machine: "claude-code", model: "claude-opus-5-5" })).launched?.model).toBe(
			"claude-opus-5-5",
		);
		const other = await spawn("enforce", { machine: "claude-code", model: "@smol" });
		expect(other.result.isError).toBe(true);
		expect(other.text).toContain("claude-code runs Anthropic's Claude models only");
	});

	test("other agent backends keep their own model choice for the Supervisor to check", async () => {
		expect((await spawn("enforce", { machine: "codex-cloud" })).launched).not.toHaveProperty("model");
		expect((await spawn("enforce", { machine: "devin", model: "fast" })).launched?.model).toBe("fast");
	});

	test("the description points at the task tool's model menu without duplicating it", async () => {
		const roleOnly = Settings.isolated({
			"supervisor.mcpUrl": "https://supervisor.test/mcp",
			modelRoles: { task: "bifrost/team-gateway/anthropic/claude-opus-5-5:medium" },
		});
		const tool = new RemoteTool({ settings: roleOnly, modelRegistry: registry } as unknown as ToolSession);
		const menu = renderModelMenu(getPerCallModelAdvertisement(roleOnly, undefined, registry));
		expect(menu).toContain("@task");
		expect(tool.description).not.toContain(menu);
		expect(tool.description).toContain("task tool's selectors");
	});
});
