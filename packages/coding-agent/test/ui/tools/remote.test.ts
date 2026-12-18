import { describe, expect, it } from "bun:test";
import { createRoot } from "@oh-my-pi/pi-tui";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { remoteSummaryLines } from "../../../src/tools/details/remote";
import type { ToolResult, ToolView, ToolViewState } from "../../../src/ui/tools/contract";
import { remotePresenter } from "../../../src/ui/tools/remote";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const env = staticEnvironment(loadThemeSync("dark", { symbolPreset: "ascii" }));
/** Kept so the cases read like the transcript calls they mirror; the presenter needs no theme. */
const theme = undefined;

interface CardOptions {
	readonly expanded: boolean;
	readonly isPartial: boolean;
	readonly renderContext?: Readonly<Record<string, unknown>>;
}

function text(lines: readonly string[]): string {
	return Bun.stripANSI(lines.join("\n"));
}

function spans(value: unknown): string {
	if (typeof value === "string") return value;
	return Array.isArray(value) ? value.map(span => (typeof span?.t === "string" ? span.t : "")).join("") : "";
}

/** A transcript block for one `remote` call, repainted with a fresh render context on every render. */
function card(
	args: unknown,
	result: ToolResult | undefined,
	options: CardOptions,
): { render(width: number): string[] } {
	const call = new ToolCall({ id: "remote-1", name: "remote", presenter: remotePresenter, args });
	call.setExpanded(options.expanded);
	if (result) {
		call.setExecutionStarted();
		call.updateResult({ ...result, content: result.content.map(block => ({ ...block })) }, options.isPartial);
	}
	return {
		render(width) {
			if (options.renderContext) call.setRenderContext({ ...options.renderContext });
			return plainToolRows(call, env, width);
		},
	};
}

/** The presenter's head (`Remote <target>`), tone and painted body for one phase. */
function described(
	present: (state: ToolViewState) => ToolView | undefined,
	options: CardOptions,
	paint: () => string[],
): { head: string; tone: ToolView["tone"]; body: string } {
	const view = createRoot(dispose => {
		try {
			return present({ argsComplete: true, executionStarted: true, ...options });
		} finally {
			dispose();
		}
	});
	return {
		head: [spans(view?.head?.title), spans(view?.head?.target)].filter(Boolean).join(" "),
		tone: view?.tone,
		body: text(paint().slice(1)),
	};
}

const remoteToolRenderer = {
	renderResult: (result: ToolResult, options: CardOptions, _theme: unknown, args?: unknown) =>
		card(args, result, options),
	renderCall: (args: unknown, options: CardOptions, _theme: unknown) => card(args, undefined, options),
	describeCall: (args: Record<string, unknown>) =>
		described(
			state => remotePresenter.call!(args, state),
			{ expanded: false, isPartial: true },
			() => card(args, undefined, { expanded: false, isPartial: true }).render(240),
		),
	describeResult: (result: ToolResult, options: CardOptions, args?: Record<string, unknown>) =>
		described(
			state => remotePresenter.result!(result as never, state, args),
			options,
			() => card(args, result, options).render(240),
		),
};

function renderResponse(op: string, payload: Record<string, unknown>): string {
	return text(
		remoteToolRenderer
			.renderResult(
				{
					content: [{ type: "text", text: JSON.stringify(payload) }],
					details: { op },
				},
				{ expanded: false, isPartial: false },
				theme,
				{ op },
			)
			.render(240),
	);
}

describe("remote tool renderer", () => {
	it("paints a spawn as an agent card instead of a JSON key dump", () => {
		const args = {
			op: "spawn",
			name: "SleepHaiku",
			message: "Run bash: ls /tmp/omp-sup-demo; then sleep 60; then reply with a haiku",
			model: "cursor/grok-4.7",
			thinking: "high",
		};
		const result = {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						op: "spawn",
						job_id: "sub_abc",
						machine: "controller",
						model_resolved: "cursor/grok-4.7",
						parent_agent_id: "Main",
						status: "running",
					}),
				},
			],
			details: {
				op: "spawn",
				jobId: "sub_abc",
				name: "SleepHaiku",
				machine: "controller",
				model: "cursor/grok-4.7",
				thinking: "high",
				status: "running",
			},
		};
		const painted = text(
			remoteToolRenderer.renderResult(result, { expanded: false, isPartial: false }, theme, args).render(150),
		);
		expect(painted).toContain("SleepHaiku");
		expect(painted).toContain("job sub_abc");
		expect(painted).not.toContain("parent_agent_id");
		expect(painted).not.toContain('"op"');
	});

	it("shows the worker's resolved model once known and keeps it after the job leaves the roster", () => {
		const args = { op: "spawn", message: "Run bash sleep 45, then reply", model: "@default" };
		const result = {
			content: [{ type: "text", text: JSON.stringify({ job_id: "sub_live", model_requested: "@default" }) }],
			details: { op: "spawn", jobId: "sub_live", name: "VerifyOk", model: "@default", status: "running" },
		};
		let live: { backend: "supervisor"; jobId: string; model?: string; thinking?: string } | undefined;
		const card = remoteToolRenderer.renderResult(
			result,
			{
				expanded: false,
				isPartial: false,
				renderContext: { resolveSupervisorExecution: (id: string) => (id === "sub_live" ? live : undefined) },
			},
			theme,
			args,
		);
		const pending = text(card.render(150));
		expect(pending).toContain("VerifyOk");
		expect(pending).not.toContain("@default");
		expect(pending).not.toContain("gpt-5.6-luna");

		live = { backend: "supervisor", jobId: "sub_live", model: "bifrost/openai/gpt-5.6-luna", thinking: "max" };
		const resolved = text(card.render(150));
		expect(resolved).toContain("gpt-5.6-luna");
		expect(resolved).toContain("max");

		live = undefined;
		expect(text(card.render(150))).toContain("gpt-5.6-luna");
	});

	it("keeps the worker's authoritative title, including an explicit clear, over the spawn receipt", () => {
		const result = {
			content: [
				{ type: "text", text: JSON.stringify({ job_id: "sub_title", session_title: "Initial investigation" }) },
			],
			details: { op: "spawn", jobId: "sub_title", name: "Builder", status: "running" },
		};
		let live: { backend: "supervisor"; jobId: string; sessionTitle?: string } | undefined;
		const card = remoteToolRenderer.renderResult(
			result,
			{
				expanded: false,
				isPartial: false,
				renderContext: { resolveSupervisorExecution: (id: string) => (id === "sub_title" ? live : undefined) },
			},
			theme,
			{ op: "spawn", message: "Investigate the queue" },
		);
		expect(text(card.render(150))).toContain("Initial investigation");
		live = { backend: "supervisor", jobId: "sub_title", sessionTitle: "Renamed investigation" };
		expect(text(card.render(150))).toContain("Renamed investigation");
		live = { backend: "supervisor", jobId: "sub_title" };
		const cleared = text(card.render(150));
		expect(cleared).not.toContain("Initial investigation");
		expect(cleared).not.toContain("Renamed investigation");
	});

	it("shows configured launch targets even when there are no registered agent sessions", () => {
		const inventory = renderResponse("machines", {
			machines: [
				{
					id: "supervisor-main",
					description: "Supervisor control host",
					hostname: "control",
					platform: "linux",
					architecture: "arm64",
					default_cwd: "/srv/omp",
					capabilities: {
						launch: { transport: "local", modes: ["new", "resume", "continue"], steerableJobs: true },
						sessions: { discovery: "agents", requiresRegistration: true },
					},
				},
				{
					id: "build-node",
					description: "Build development host",
					hostname: "buildbox",
					platform: "linux",
					architecture: "x64",
					default_cwd: "/workspace",
					capabilities: {
						launch: { transport: "ssh-rpc", modes: ["new", "resume", "continue"], steerableJobs: true },
						sessions: { discovery: "agents", requiresRegistration: true },
					},
				},
			],
			count: 2,
		});
		expect(inventory).toContain("2 configured launch targets");
		expect(inventory).toContain("reachability not checked");
		expect(inventory).toContain("machine supervisor-main");
		expect(inventory).toContain("Supervisor control host");
		expect(inventory).toContain("hostname control");
		expect(inventory).toContain("linux/arm64");
		expect(inventory).toContain("launch local");
		expect(inventory).toContain("machine build-node");
		expect(inventory).toContain("Build development host");
		expect(inventory).toContain("hostname buildbox");
		expect(inventory).toContain("linux/x64");
		expect(inventory).toContain("launch ssh-rpc");
		expect(inventory).toContain("modes new/resume/continue");
		expect(inventory).toContain("steerable jobs");
		expect(inventory).toContain("cwd /workspace");

		const sessions = renderResponse("list", { agents: [], count: 0 });
		expect(sessions).toContain("no registered agent sessions");
		expect(sessions).not.toContain("no configured launch targets");
	});

	it("retains every configured alias without inventing missing host metadata or capabilities", () => {
		const inventory = renderResponse("machines", {
			machines: Array.from({ length: 10 }, (_, index) => ({ id: `host-${index}` })),
			count: 10,
		});
		expect(inventory).toContain("10 configured launch targets");
		expect(inventory).toContain("machine host-9");
		for (const unknown of [
			"hostname",
			"linux",
			"darwin",
			"arm64",
			"x64",
			"launch local",
			"ssh-rpc",
			"modes",
			"cwd",
		]) {
			expect(inventory).not.toContain(unknown);
		}
		expect(renderResponse("machines", { machines: [], count: 0 })).toContain("no configured launch targets");
	});

	it("distinguishes registered agent ids, machine aliases, and reported host identities", () => {
		const sessions = renderResponse("list", {
			agents: [
				{
					agent_id: "agt_editor",
					name: "Editor",
					status: "idle",
					machine: "build-node",
					description: "Development session",
					host: { hostname: "buildbox", platform: "linux", architecture: "x64" },
				},
			],
			count: 1,
		});
		expect(sessions).toContain("1 registered agent session");
		expect(sessions).toContain("Editor");
		expect(sessions).toContain("agt_editor");
		expect(sessions).toContain("idle");
		expect(sessions).toContain("machine build-node");
		// The machine alias names the host; static host identity stays out of list rows.
		expect(sessions).not.toContain("hostname buildbox");
		expect(sessions).not.toContain("linux/x64");
		expect(sessions).toContain("Development session");
		expect(sessions).not.toContain("configured launch target");

		const unnamed = renderResponse("list", {
			agents: [{ agent_id: "agt_unnamed", status: "running", machine: "build-node" }],
			count: 1,
		});
		expect(unnamed).toContain("agt_unnamed");
		expect(unnamed).toContain("running");
	});

	it("lists a configured Grok webhook as an endpoint, never as a running bot", () => {
		const list = renderResponse("list", {
			agents: [
				{
					agent_id: "grok-research",
					name: "Research",
					source: "grok",
					transport: "webhook",
					status: "live",
					busy: true,
					model: "grok-4",
				},
				{
					agent_id: "sub_20261017_a1",
					name: "Builder",
					session_title: "Fix flaky login test",
					source: "job",
					transport: "rpc",
					status: "done",
					start_time: "2026-10-17T10:00:00Z",
					end_time: "2026-10-17T10:03:00Z",
				},
			],
			count: 2,
		});
		const webhook = list.split("\n").find(line => line.includes("grok-research"));
		expect(webhook).toContain("Research");
		expect(webhook).toContain("configured");
		expect(webhook).toContain("grok-webhook");
		expect(webhook).not.toContain("live");
		expect(webhook).not.toContain("busy");
		expect(webhook).not.toContain("grok-4");
		const job = list.split("\n").find(line => line.includes("sub_20261017_a1"));
		expect(job).toContain("Builder");
		expect(job).toContain("Fix flaky login test");
		expect(job).toContain("done");
		// A finished job reports its frozen actual span, not time since it started.
		expect(job).toMatch(/(^|\s)3m(\s|$)/);
		// Constant route and Supervisor source/transport stay out of the row.
		expect(job).not.toContain("route supervisor");
		expect(job).not.toContain("job/rpc");
		// A configured webhook is never counted as a registered agent session (line 0 is the status line).
		const header = list.split("\n")[1]!;
		expect(header).toContain("1 registered agent session");
		expect(header).toContain("1 configured webhook");
	});

	it("keeps status, list, and steer compact", () => {
		const status = text(
			remoteToolRenderer
				.renderResult(
					{
						content: [
							{
								type: "text",
								text: JSON.stringify({
									title: "SleepHaiku",
									status: "running",
									model_resolved: "bifrost/openai/gpt-5.6-luna",
									thinking: "max",
									machine: "controller",
									elapsed_s: 12,
									last_tool: "bash",
								}),
							},
						],
						details: { op: "status", jobId: "sub_abc" },
					},
					{ expanded: false, isPartial: false },
					theme,
					{ op: "status", to: "sub_abc" },
				)
				.render(120),
		);
		expect(status).toContain("SleepHaiku");
		expect(status).toContain("running");
		expect(status).toContain("gpt-5.6-luna");
		expect(status).toContain("bash");
		expect(status).not.toContain("model_resolved");

		const list = text(
			remoteToolRenderer
				.renderResult(
					{
						content: [{ type: "text", text: JSON.stringify({ jobs: [{ id: "sub_abc", status: "running" }] }) }],
						details: { op: "list" },
					},
					{ expanded: false, isPartial: false },
					theme,
					{ op: "list" },
				)
				.render(80),
		);
		// A nameless job is identified by its id exactly once.
		expect(list.match(/sub_abc/g)).toHaveLength(1);
		expect(list).toContain("running");
		expect(list).not.toContain("{");

		const steer = text(
			remoteToolRenderer
				.renderCall(
					{ op: "steer", to: "sub_abc", message: "stop sleeping" },
					{ expanded: false, isPartial: true },
					theme,
				)
				.render(80),
		);
		expect(steer).toContain("steer");
		expect(steer).toContain("sub_abc");
		expect(steer).not.toContain('"message"');
	});
	it("heads non-spawn ops with a Remote status line over the compact body", () => {
		const result = {
			content: [{ type: "text", text: "SleepHaiku (sub_abc) · running" }],
			details: {
				op: "status",
				jobId: "sub_abc",
				payload: { title: "SleepHaiku", status: "running", last_tool: "bash" },
			},
		};
		const lines = text(
			remoteToolRenderer
				.renderResult(result, { expanded: false, isPartial: false }, theme, { op: "status", to: "sub_abc" })
				.render(120),
		).split("\n");
		expect(lines[0]).toContain("Remote");
		expect(lines[0]).toContain("status sub_abc");
		expect(lines[1]).toContain("SleepHaiku");
		expect(lines[1]).toContain("running");
		expect(lines[2]).toContain("bash");
	});

	it("describes calls and results for native hosts instead of raw JSON", () => {
		const call = remoteToolRenderer.describeCall({ op: "cancel", to: "sub_abc" });
		expect(spans(call?.head)).toBe("Remote cancel sub_abc");
		const payload = { jobs: [{ id: "sub_abc", status: "running" }] };
		const view = remoteToolRenderer.describeResult!(
			{ content: [{ type: "text", text: JSON.stringify(payload) }], details: { op: "list" } },
			{ expanded: false, isPartial: false },
			{ op: "list" },
		);
		expect(spans(view?.head)).toBe("Remote list");
		const body = view?.body ?? "";
		expect(body).toContain("list · 1 job");
		expect(body).toContain("sub_abc running");
		expect(body).not.toContain("{");
		const spawn = remoteToolRenderer.describeResult!(
			{
				content: [{ type: "text", text: "spawned SleepHaiku (sub_abc) · running · controller" }],
				details: {
					op: "spawn",
					jobId: "sub_abc",
					name: "SleepHaiku",
					machine: "controller",
					status: "running",
					payload: { job_id: "sub_abc" },
				},
			},
			{ expanded: false, isPartial: false },
			{ op: "spawn", message: "Write a haiku" },
		);
		expect(spans(spawn?.head)).toBe("Remote SleepHaiku");
		expect(spawn?.body ?? "").toContain("job sub_abc");
		const failed = remoteToolRenderer.describeResult!(
			{
				content: [{ type: "text", text: "Supervisor status failed: gone." }],
				details: { op: "status", jobId: "sub_abc" },
				isError: true,
			},
			{ expanded: false, isPartial: false },
			{ op: "status", to: "sub_abc" },
		);
		expect(failed?.tone).toBe("error");
	});

	it("summarizes payloads for the model without row caps or a truncated report", () => {
		const rows = Array.from({ length: 12 }, (_, index) => ({ id: `sub_${index}`, status: "done" }));
		const list = remoteSummaryLines("list", { op: "list" }, { op: "list" }, { jobs: rows }, "", true);
		expect(list[0]).toBe("list · 12 jobs");
		expect(list).toHaveLength(13);
		expect(list.join("\n")).not.toContain("more jobs");
		expect(remoteSummaryLines("list", { op: "list" }, { op: "list" }, { jobs: rows }, "")).toContain("… 4 more jobs");

		const report = Array.from({ length: 10 }, (_, index) => `line ${index} ${"x".repeat(150)}`).join("\n");
		const full = remoteSummaryLines(
			"result",
			{ op: "result", to: "sub_abc" },
			{ op: "result" },
			{ status: "done", report },
			"",
			true,
		);
		expect(full).toEqual(["sub_abc done", report]);
		const events = JSON.stringify({ events: [{ cursor: 1 }] });
		expect(
			remoteSummaryLines("events", { op: "events" }, { op: "events" }, JSON.parse(events), events, true),
		).toEqual([events]);
		expect(
			remoteSummaryLines(
				"cancel",
				{ op: "cancel", to: "sub_abc" },
				{ op: "cancel", jobId: "sub_abc" },
				{ status: "canceled", canceled: true },
				"",
				true,
			),
		).toEqual(["canceled sub_abc · canceled"]);
	});

	it("flags a refused cancel, an undelivered steer, and a truncated report on the card", () => {
		expect(renderResponse("cancel", { job_id: "sub_abc", status: "done", canceled: false })).toContain(
			"not canceled sub_abc (already done)",
		);
		expect(renderResponse("steer", { job_id: "sub_abc", delivered: false })).toContain("not delivered");
		const truncated = renderResponse("result", { job_id: "sub_abc", status: "done", report: "a", truncated: true });
		expect(truncated).toContain("truncated: the Supervisor cut this report short");
		// The card stays compact: contract ids are for the model-facing summary only.
		expect(renderResponse("status", { job_id: "sub_abc", status: "running", session_id: "sess_1" })).not.toContain(
			"session_id",
		);
	});
});

describe("remote model facts", () => {
	const payload = {
		job_id: "sub_fb",
		status: "done",
		model_requested: "@smol",
		thinking_requested: "low",
		model_resolved: "anthropic/claude-haiku-5-5",
		thinking: "xhigh",
		fallback: true,
		fallback_from: "factory-droid/claude-haiku-5-5:low",
		fallback_reason: "Usage preflight: quota at reserve",
		models_used: ["factory-droid/deepseek-v4.1-flash-1017", "anthropic/claude-haiku-5-5"],
		report: "PONG",
	};
	const facts = [
		"requested @smol low",
		"fallback from factory-droid/claude-haiku-5-5:low (Usage preflight: quota at reserve)",
		"models_used factory-droid/deepseek-v4.1-flash-1017, anthropic/claude-haiku-5-5",
	];

	it("puts the requested selector and effort beside the model that ran and its fallback", () => {
		const result = remoteSummaryLines("result", { op: "result", to: "sub_fb" }, { op: "result" }, payload, "", true);
		for (const line of ["model_resolved anthropic/claude-haiku-5-5", "thinking xhigh", ...facts]) {
			expect(result).toContain(line);
		}
		const status = remoteSummaryLines("status", { op: "status", to: "sub_fb" }, { op: "status" }, payload, "", true);
		expect(status[0]).toContain("claude-haiku-5-5 · fallback");
		for (const line of facts) expect(status).toContain(line);
	});

	it("says nothing about fallback when the requested role served the job", () => {
		const clean = { ...payload, fallback: false, models_used: ["anthropic/claude-haiku-5-5"] };
		const lines = remoteSummaryLines("result", { op: "result", to: "sub_fb" }, { op: "result" }, clean, "", true);
		expect(lines).toContain("requested @smol low");
		expect(lines.some(line => line.startsWith("fallback") || line.startsWith("models_used"))).toBe(false);
	});

	it("lists a machine's roles, fallback chains and model efforts", () => {
		const lines = remoteSummaryLines(
			"models",
			{ op: "models" },
			{ op: "models" },
			{
				machine: "mac",
				roles: { smol: "bifrost/team-gateway/anthropic/claude-haiku-5-5:low" },
				fallback_chains: { smol: ["a:max", "b:xhigh"] },
				models: [{ selector: "bifrost/team-gateway/anthropic/claude-haiku-5-5", thinking: ["low", "high"] }],
			},
			"",
			true,
		);
		expect(lines).toEqual([
			"models · mac · 1 roles · 1 models",
			"role @smol bifrost/team-gateway/anthropic/claude-haiku-5-5:low",
			"fallback @smol a:max → b:xhigh",
			"model bifrost/team-gateway/anthropic/claude-haiku-5-5 (low|high)",
		]);
	});
});
