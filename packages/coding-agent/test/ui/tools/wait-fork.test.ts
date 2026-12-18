/**
 * Fork wait rendering: peer identity on jobs and agents, agent runtime and
 * draining states, capture warnings, jobless outcomes (elapsed window,
 * nothing to wait for, settled Supervisor child) and IRC card identity/lag.
 * Terminal rows come from the `wait`/`omp.irc` looks; native facts from the
 * presenter's described body.
 */
import { describe, expect, it, setSystemTime } from "bun:test";
import { createRoot, isUiNode, type JSXNode, resolveChildren } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { describeTree } from "@oh-my-pi/pi-tui/testing/corpus";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools/irc";
import "../../../src/ui/styles/tools/wait";
import { type AgentPeerMetadata, formatAgentPeer } from "../../../src/irc/irc-types";
import type { JobWidgetView } from "../../../src/tools/details/job-widget";
import type { AgentActivitySnapshot, CoordinationDetails, JobSnapshot } from "../../../src/tools/details/wait";
import { formatArtifactErrorNotice } from "../../../src/tools/output-meta-format";
import type { ToolResult, ToolView } from "../../../src/ui/tools/contract";
import { type IrcMessage, IrcMessageCard } from "../../../src/ui/tools/irc";
import { waitPresenter } from "../../../src/ui/tools/wait";
import { ToolCall } from "../../../src/ui/transcript/tool-block";
import { plainToolRows } from "./screens";

const theme = loadThemeSync("dark");
const env = staticEnvironment(theme);
const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const SENDER_ID = "sender.raw-17";
const RECIPIENT_ID = "recipient.raw-29";
const SENDER_PEER: AgentPeerMetadata = {
	name: "Map\u0000le\n  Scout\u202e",
	title: "Dependency\t\u001b[31maudit\u001b[0m\r\n turn",
	route: "omp",
};
const RECIPIENT_PEER: AgentPeerMetadata = {
	name: "Cedar\u0007\nReviewer",
	title: "Release\t readiness\u2028pass",
	route: "supervisor",
};

interface Described {
	readonly k: string;
	readonly key?: string;
	readonly p?: Record<string, unknown>;
	readonly c?: readonly Described[];
}

type WaitResult = ToolResult<CoordinationDetails>;

function spanText(value: unknown): string {
	if (typeof value === "string") return value;
	return Array.isArray(value) ? value.map(span => (typeof span?.t === "string" ? span.t : "")).join("") : "";
}

function describeBody(body: JSXNode | undefined): Described[] {
	return createRoot(dispose => {
		try {
			const nodes = body === undefined ? [] : resolveChildren(body)();
			return nodes.map(node => describeTree(node, env, 420) as Described);
		} finally {
			dispose();
		}
	});
}

function flat(nodes: readonly Described[]): Described[] {
	return nodes.flatMap(node => [node, ...flat(node.c ?? [])]);
}

function byRole(nodes: readonly Described[], role: string): Described[] {
	return flat(nodes).filter(node => node.p?.role === role);
}

function nativeText(nodes: readonly Described[]): string {
	return flat(nodes)
		.flatMap(node =>
			node.p ? ["head", "text", "spans", "label", "value", "detail"].map(key => spanText(node.p![key])) : [],
		)
		.filter(Boolean)
		.join("\n");
}

function expectSafeIdentity(label: string, parts: readonly string[]): void {
	for (const part of parts) expect(label).toContain(part);
	expect(label).not.toMatch(CONTROL);
}

function view(result: WaitResult, expanded: boolean, isPartial: boolean): ToolView {
	const out = waitPresenter.result!(result, { expanded, isPartial } as never, {});
	if (!out) throw new Error("expected a wait view");
	return out;
}

function rows(result: WaitResult, expanded: boolean, isPartial: boolean, width = 420): string[] {
	const call = new ToolCall({ id: "wait-1", name: "wait", presenter: waitPresenter, args: {} });
	call.setExpanded(expanded);
	call.setExecutionStarted();
	call.updateResult({ ...result, content: result.content }, isPartial);
	return plainToolRows(call, env, width).filter(Boolean);
}

function waitResult(details: Omit<CoordinationDetails, "op">, text = ""): WaitResult {
	return { content: [{ type: "text", text }], details: { op: "wait", ...details } };
}

describe("peer presentation", () => {
	it.each(["omp", "supervisor", "grok-webhook"] as const)(
		"formats a distinct name, title, raw address and %s route as one safe line",
		route => {
			const label = formatAgentPeer(SENDER_ID, { ...SENDER_PEER, route });
			expectSafeIdentity(label, [SENDER_ID, "Map", "le", "Scout", "Dependency audit turn", route]);
		},
	);

	it("retains title-only identities and does not repeat equal name/title/address fields", () => {
		expectSafeIdentity(formatAgentPeer(SENDER_ID, { title: "Policy review", route: "grok-webhook" }), [
			SENDER_ID,
			"Policy review",
			"grok-webhook",
		]);
		const label = formatAgentPeer(SENDER_ID, { name: SENDER_ID, title: SENDER_ID, route: "omp" });
		expect(label.split(SENDER_ID)).toHaveLength(2);
		expect(label).toContain("omp");
	});

	it("uses only the raw address when historical metadata is absent or empty", () => {
		for (const peer of [undefined, {}, { name: " \n\t", title: "  " }]) {
			expect(formatAgentPeer(SENDER_ID, peer)).toBe(SENDER_ID);
		}
	});
});

describe("IRC cards", () => {
	const NOW = 1_800_000_000_000;

	function paintCard(message: IrcMessage, width: number): { rows: string[]; card: Described } {
		const cardEnv = staticEnvironment(theme, { now: NOW });
		setSystemTime(new Date(NOW));
		try {
			return createRoot(dispose => {
				try {
					const node = IrcMessageCard({ message, expanded: () => true });
					if (!isUiNode(node)) throw new Error("expected an IRC card node");
					const painted = paintNode(cardEnv, node, width).rows.map(row => Bun.stripANSI(row).trimEnd());
					return { rows: painted, card: describeTree(node, cardEnv, width) as Described };
				} finally {
					dispose();
				}
			});
		} finally {
			setSystemTime();
		}
	}

	it("leads a native peer with its stable id and keeps id and route ahead of a long title on a narrow card", () => {
		const { rows: painted } = paintCard(
			{
				kind: "incoming",
				from: "AuthLoader",
				fromPeer: {
					name: "scout",
					title: "Investigate the remote queue backlog across every configured worker machine",
					route: "omp",
				},
				body: "Backlog mapped",
				timestamp: NOW,
			},
			60,
		);
		const header = painted[0]!;
		expect(header).toContain("AuthLoader");
		expect(header.indexOf("AuthLoader")).toBeLessThan(header.indexOf("scout"));
		expect(header).toContain("[omp]");
		expect(Bun.stringWidth(header)).toBeLessThanOrEqual(60);
	});

	for (const kind of ["incoming", "autoreply", "relay", "workpool"] as const) {
		it.each([true, false])(`renders ${kind} text and native identity snapshots (metadata: %s)`, metadata => {
			const body = "Map the public API";
			const message: IrcMessage = {
				kind,
				from: SENDER_ID,
				to: RECIPIENT_ID,
				fromPeer: metadata ? SENDER_PEER : undefined,
				toPeer: metadata ? RECIPIENT_PEER : undefined,
				body,
				timestamp: NOW - 65_000,
				pool: "release",
				mode: "review",
			};
			const { rows: painted, card } = paintCard(message, 420);
			const header = painted[0]!;
			const senderParts = [SENDER_ID, ...(metadata ? ["Map", "le", "Scout", "Dependency audit turn", "omp"] : [])];
			const toParts = [
				RECIPIENT_ID,
				...(metadata ? ["Cedar Reviewer", "Release readiness pass", "supervisor"] : []),
			];
			const parts = kind === "incoming" ? senderParts : kind === "relay" ? [...senderParts, ...toParts] : toParts;
			expectSafeIdentity(header, parts);
			expect(header).toMatch(/\bago\b/);
			expect(header).not.toMatch(/\b(?:elapsed|ran|registered|sent|delivered)\b/);
			expect(painted.join("\n")).toContain(body);

			expect(card).toMatchObject({ k: "card", p: { role: `omp.irc.${kind}`, tone: "info", collapsible: true } });
			expectSafeIdentity(spanText(card.p?.head), parts);
			const ages = flat(card.c ?? []).filter(node => node.k === "elapsed");
			expect(ages).toHaveLength(1);
			expect(ages[0]).toMatchObject({ p: { age: 65_000 } });
			expect(ages[0]?.p?.stopped).toBeUndefined();
			expect(nativeText(card.c ?? [])).toMatch(/\bago\b/);
			expect(nativeText(card.c ?? [])).not.toMatch(/\b(?:elapsed|ran|registered)\b/);
			expect(flat(card.c ?? []).find(node => node.k === "md")).toMatchObject({ p: { text: body } });
			if (!metadata) expect(header).not.toMatch(/\[(?:omp|supervisor|grok-webhook)\]/);
		});
	}

	it("shows send age and delivery separately when delivery lagged", () => {
		const message: IrcMessage = {
			kind: "incoming",
			from: SENDER_ID,
			body: "late hello",
			sentAt: NOW - 25 * 60_000,
			timestamp: NOW - 5_000,
		};
		const { rows: painted, card } = paintCard(message, 420);
		expect(painted[0]).toContain("sent 25m ago");
		expect(painted[0]).toContain("delivered now");
		const ages = flat(card.c ?? []).filter(node => node.k === "elapsed");
		expect(ages).toEqual([expect.objectContaining({ p: expect.objectContaining({ age: 25 * 60_000 }) })]);
		expect(nativeText(card.c ?? [])).toContain("ago · delivered now");
	});
});

describe("job peer identity", () => {
	it.each([undefined, "sub_remote-73"])(
		"retains captured peer presentation and raw job/agent addresses in a completed snapshot (%s)",
		agentUrlId => {
			const id = "task_job-41";
			const result = waitResult({
				jobs: [
					{
						id,
						type: "task",
						status: "completed",
						label: id,
						agentUrlId,
						peer: SENDER_PEER,
						durationMs: 8_700,
						resultText: "Dependency review complete",
					},
				],
			});
			const parts = [id, agentUrlId ?? id, "Map", "le", "Scout", "Dependency audit turn", "omp"];
			const painted = rows(result, true, false);
			const row = painted.find(line => line.includes(id));
			if (!row) throw new Error("expected the completed job's identity row");
			expectSafeIdentity(row, parts);
			expect(painted.join("\n")).toContain("Dependency review complete");

			const body = describeBody(view(result, true, false).body);
			const [tile] = byRole(body, "omp.job.tile");
			if (!tile) throw new Error("expected a native job tile");
			expect(tile).toMatchObject({ p: { tone: "success" } });
			const [lead] = byRole([tile], "omp.job.tile.lead");
			if (!lead) throw new Error("expected native job identity spans");
			expectSafeIdentity(spanText(lead.p?.spans), parts);
			expect(flat([tile]).find(node => node.k === "elapsed")).toMatchObject({ p: { age: 8_700, stopped: 8_700 } });
		},
	);

	it.each([false, true])("keeps peer identity beside live widget progress without duplicating it (%s)", prefixed => {
		const id = "job_4";
		const agentUrlId = "peer_7";
		const peer: AgentPeerMetadata = { name: "Sc\u0000out", title: "\u001b[31maudit\u001b[0m", route: "omp" };
		const identity = `${formatAgentPeer(agentUrlId, peer)} · job ${id}`;
		const stage = "decoding new samples";
		const widget: JobWidgetView = {
			title: "loadtest · decode throughput",
			stage: prefixed ? `${identity} · ${stage}` : stage,
			headline: { text: "186 tok/s", label: "decode" },
			blocks: [{ kind: "spark", label: "tok/s", values: [120, 150, 186], min: 0, max: 220, last: "186 tok/s" }],
			state: "live",
			updatedAt: 1_800_000_000_000,
		};
		const result = waitResult({
			jobs: [
				{
					id,
					agentUrlId,
					peer,
					type: "task",
					status: "running",
					label: id,
					durationMs: 1_200,
					stage: "stale task stage",
					widget,
				},
			],
		});
		const body = describeBody(view(result, true, true).body);
		const [progress] = byRole(body, "omp.job.tile.stage");
		if (!progress) throw new Error("expected widget stage beside its chart");
		const nativeOutput = nativeText([progress]);
		expectSafeIdentity(nativeOutput, [id, agentUrlId, "Sc", "out", "audit", "omp"]);
		expect(nativeOutput).toContain(stage);
		expect(nativeOutput.split(identity)).toHaveLength(2);
		const output = rows(result, true, true).join("\n");
		expect(output).toContain(stage);
		expect(output.split(identity)).toHaveLength(2);
		expect(output).not.toContain("stale task stage");
		expect(widget.stage).toBe(prefixed ? `${identity} · ${stage}` : stage);
	});
});

describe("capture warnings", () => {
	it("keeps a settled job's capture warning on the card, keyed by the job", () => {
		const result = waitResult({
			jobs: [
				{
					id: "bg_2",
					type: "bash",
					status: "failed",
					label: "hyperfine --runs 30 bench",
					durationMs: 900,
					exitCode: 1,
					meta: { artifactError: "write" },
				},
			],
		});
		const body = describeBody(view(result, true, false).body);
		const notice = flat(body).find(node => node.key === "artifact:bg_2");
		expect(notice).toMatchObject({ k: "text", p: { role: "omp.tool.notice" } });
		expect(nativeText(notice ? [notice] : [])).toContain(formatArtifactErrorNotice("write"));
		expect(nativeText(notice ? [notice] : [])).toContain("bg_2");
	});

	it.each([true, false])(
		"retains source and report capture warnings in live and replayed snapshots (%s)",
		isPartial => {
			for (const report of [false, true]) {
				const jobs: JobSnapshot[] = [
					{
						id: "source_1",
						type: "bash",
						status: "completed",
						label: "source output",
						durationMs: 100,
						meta: { artifactError: "write" },
						resultText: "SOURCE_OUTPUT_SENTINEL",
					},
					{
						id: "source_2",
						type: "bash",
						status: "completed",
						label: "historical output",
						durationMs: 50,
						artifactError: "open",
					},
				];
				const original = waitResult({
					meta: {
						artifactError: "write",
						...(report ? { source: { type: "report", value: "artifact://wait_report" } as const } : {}),
					},
					jobs,
				});
				const result: WaitResult = isPartial ? original : JSON.parse(JSON.stringify(original));
				const presented = view(result, false, isPartial);
				const body = describeBody(presented.body);
				const notices = byRole(body, "omp.tool.notice");
				expect(notices).toHaveLength(report ? 3 : 2);
				const output = nativeText(notices);
				expect(output.split(formatArtifactErrorNotice("write"))).toHaveLength(report ? 3 : 2);
				expect(output.split(formatArtifactErrorNotice("open"))).toHaveLength(2);
				expect(output).toContain("source_1");
				expect(output).toContain("source_2");
				expect(nativeText(body)).not.toContain("SOURCE_OUTPUT_SENTINEL");
				expect(presented.tone).toBe("warning");
				const painted = rows(result, false, isPartial).join("\n");
				expect(painted.split(formatArtifactErrorNotice("write"))).toHaveLength(report ? 3 : 2);
				expect(painted.split(formatArtifactErrorNotice("open"))).toHaveLength(2);
			}
		},
	);

	it("retains a failed report capture without any jobs", () => {
		const result = waitResult(
			{ jobs: [], meta: { artifactError: "flush", source: { type: "report", value: "artifact://empty" } } },
			"No jobs",
		);
		expect(nativeText(describeBody(view(result, false, false).body))).toContain(formatArtifactErrorNotice("flush"));
		expect(rows(result, false, false).join("\n")).toContain(formatArtifactErrorNotice("flush"));
	});
});

describe("agent activity snapshots", () => {
	const agent: AgentActivitySnapshot = {
		id: SENDER_ID,
		name: SENDER_PEER.name,
		sessionTitle: SENDER_PEER.title,
		route: "supervisor",
		activity: "reviewing dependencies",
		ageMs: 3_600_000,
		durationMs: 8_000,
		status: "running",
		live: true,
	};

	function snapshots(snapshot: AgentActivitySnapshot, isPartial: boolean) {
		const result = waitResult({ jobs: [], agents: [snapshot] });
		const body = describeBody(view(result, true, isPartial).body);
		const row = flat(body).find(node => node.key === `agent:${snapshot.id}`);
		if (!row) throw new Error("expected a native agent activity row");
		expect(row).toMatchObject({ k: "row", p: { role: "omp.wait.agent" } });
		const painted = rows(result, true, isPartial).join("\n");
		for (const output of [painted, nativeText([row])]) {
			for (const part of [SENDER_ID, "Map", "le", "Scout", "Dependency audit turn", "supervisor", agent.activity!])
				expect(output).toContain(part);
			expect(output).not.toContain("\u0000");
			expect(output).not.toContain("\u202e");
		}
		return { painted, row };
	}

	it("titles a jobless snapshot by its agents, not as running agents", () => {
		const { painted } = snapshots({ ...agent, status: "done" }, false);
		expect(painted).toContain("1 agent — no jobs");
		expect(painted).not.toContain("running agent");
	});

	it.each([true, false])(
		"uses current runtime, not registration age, in live and historical snapshots (%s)",
		isPartial => {
			const { painted, row } = snapshots(agent, isPartial);
			for (const output of [painted, nativeText([row])]) {
				expect(output).toMatch(/\belapsed\b/);
				expect(output).not.toMatch(/\bregistered\b|\b1h\b/);
			}
			expect(painted).toMatch(/\b8(?:\.0)?s\b/);
			const timers = flat([row]).filter(node => node.k === "elapsed");
			expect(timers).toHaveLength(1);
			expect(timers[0]).toMatchObject({ p: { age: 8_000 } });
			expect(timers[0]?.p?.stopped).toBe(isPartial ? undefined : 8_000);
		},
	);

	it.each(["done", "error", "canceled", "timed_out"] as const)(
		"keeps terminal %s results draining with frozen runtime even if a live ref remains",
		status => {
			const { painted, row } = snapshots({ ...agent, status }, true);
			for (const output of [painted, nativeText([row])]) {
				expect(output).toContain(status);
				expect(output).toMatch(/\bdraining\b/);
				expect(output).toMatch(/\bran\b/);
				expect(output).not.toMatch(/\belapsed\b|\bregistered\b|\b1h\b/);
			}
			expect(painted).toMatch(/\b8(?:\.0)?s\b/);
			const nodes = flat([row]);
			const badge = nodes.find(node => node.k === "badge");
			expect(badge).toMatchObject({ p: { text: expect.stringContaining(status) } });
			expect(badge?.p?.tone).not.toBe("accent");
			expect(nodes.filter(node => node.k === "elapsed")).toEqual([
				expect.objectContaining({ p: expect.objectContaining({ age: 8_000, stopped: 8_000 }) }),
			]);
		},
	);

	it("shows registration age explicitly when no runtime was observed", () => {
		const { painted, row } = snapshots({ ...agent, durationMs: undefined }, true);
		for (const output of [painted, nativeText([row])]) {
			expect(output).toMatch(/\bregistered\b/);
			expect(output).toMatch(/\b1h\b/);
			expect(output).toMatch(/\bago\b/);
			expect(output).not.toMatch(/\b(?:elapsed|ran)\b/);
		}
		expect(flat([row]).some(node => node.k === "elapsed")).toBe(false);
	});
});

describe("jobless wait results", () => {
	const NOTICE = "<system-notice>You have waited 1m15s with nothing new.</system-notice>";
	const warningGlyph = Bun.stripANSI(theme.symbols.symbol("status.warning"));

	function jobless(texts: string[], details: Omit<CoordinationDetails, "op">): WaitResult {
		return { content: texts.map(text => ({ type: "text", text })), details: { op: "wait", ...details } };
	}

	it("renders an elapsed window as one quiet line and never shows the model-facing notice", () => {
		const result = jobless(["No Supervisor child settled within 30.0s. Nothing else left? End your turn.", NOTICE], {
			jobs: [],
			outcome: "elapsed",
			windowMs: 30_000,
		});
		const lines = rows(result, false, false, 200);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("Wait");
		expect(lines[0]).toContain("no change");
		expect(lines[0]).toContain("30.0s");
		expect(lines[0]).not.toContain(warningGlyph);
		const presented = view(result, false, false);
		expect(presented.tone).toBe("info");
		expect(spanText(presented.label)).toContain("no change · 30.0s");
		expect(nativeText(describeBody(presented.body))).toBe("");
		expect(JSON.stringify(presented.term)).not.toContain("system-notice");
	});

	it("recognises an elapsed window recorded before results carried their outcome", () => {
		const result = jobless(["No reply within 5.0s. Nothing else left? End your turn.", NOTICE], { jobs: [] });
		const lines = rows(result, false, false, 200);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("no change");
		expect(lines[0]).toContain("5.0s");
		expect(view(result, false, false).tone).toBe("info");
	});

	it("keeps the warning tone for nothing to wait for, with a single warning glyph", () => {
		const text = "Nothing to wait for: no background job or service you started is running.";
		const result = jobless([text], { jobs: [], outcome: "nothing" });
		const output = rows(result, false, false, 200).join("\n");
		expect(output).toContain(text);
		expect(output.split(warningGlyph).length - 1).toBe(1);
		const presented = view(result, false, false);
		expect(presented.tone).toBe("warning");
		expect(nativeText(describeBody(presented.body))).toContain(text);
	});

	it("reports a settled Supervisor child as news, not a warning, and only its first block", () => {
		const text = "A Supervisor child settled; its result arrives as the next message.";
		const result = jobless([text, NOTICE], { jobs: [], outcome: "settled" });
		const output = rows(result, false, false, 200).join("\n");
		expect(output).toContain(text);
		expect(output).not.toContain(warningGlyph);
		expect(output).not.toContain("system-notice");
		const presented = view(result, false, false);
		expect(presented.tone).toBe("info");
		expect(nativeText(describeBody(presented.body))).toBe(text);
	});

	it("lists the Supervisor children an elapsed wait was waiting on", () => {
		const result = jobless(["No Supervisor child settled within 1m."], {
			jobs: [],
			outcome: "elapsed",
			windowMs: 60_000,
			agents: [
				{
					id: "sub_nyc",
					route: "supervisor",
					activity: "[Supervisor] worker1 · connected",
					status: "running",
					durationMs: 720_000,
					ageMs: 720_000,
					live: true,
				},
			],
		});
		const lines = rows(result, false, false, 200);
		expect(lines[0]).toContain("Wait");
		expect(lines[0]).toContain("no change");
		expect(lines[0]).not.toContain("no jobs");
		expect(lines.join("\n")).toContain("[Supervisor] worker1");
		expect(lines.join("\n")).toContain("12m");
		const presented = view(result, false, false);
		expect(spanText(presented.label)).toContain("no change · 1m");
		expect(nativeText(describeBody(presented.body))).toContain("[Supervisor] worker1");
	});
});
