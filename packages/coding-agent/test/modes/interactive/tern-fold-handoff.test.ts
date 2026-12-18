/**
 * Tern's own work fold: on its native surface omp forms no fold rows of its own (a span's work, a wait or
 * IRC run, older turns). Every block stays drawn raw for Tern to group, with what that fold reads on each
 * tool node: its intent line, its time, its filesystem access and its diff stat.
 */
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { InteractiveModeContext } from "../../../src/modes/types";
import { initTheme } from "../../../src/ui/theme/service";
import { contextDisplay, createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { nativeShell } from "../../helpers/native-shell";

beforeAll(() => {
	initTheme();
});

afterAll(() => {
	setSystemTime();
});

function prompt(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: 1 } as AgentMessage;
}

function reply(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-test",
		stopReason: "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 1,
	} as AssistantMessage;
}

let clock = Date.UTC(2026, 11, 3, 12);

/** One settled call taking `tookMs`. */
function call(
	ctx: InteractiveModeContext,
	id: string,
	name: string,
	args: Record<string, unknown>,
	result: { readonly text: string; readonly details?: unknown },
	tookMs = 1_200,
): void {
	setSystemTime(clock);
	const pending = ctx.presentToolCall({ name, args, tool: undefined, id, cwd: "/", timestamp: clock });
	pending.setArgsComplete(id);
	pending.setExecutionStarted(id);
	clock += tookMs;
	setSystemTime(clock);
	pending.updateResult(
		{ content: [{ type: "text", text: result.text }], details: result.details ?? {}, timestamp: clock } as never,
		false,
		id,
	);
}

/** A turn of seven steps: bash, read, edit, a wait on a job, an IRC message and two more calls. */
function workTurn(ctx: InteractiveModeContext, turn: string): void {
	ctx.presentMessage(prompt("do the work"));
	call(
		ctx,
		`b1${turn}`,
		"bash",
		{ command: "ls src", i: "Listing sources" },
		{ text: "a.ts", details: { access: "read" } },
	);
	call(ctx, `r1${turn}`, "read", { path: "src/a.ts", i: "Reading a.ts" }, { text: "export {}" });
	call(
		ctx,
		`e1${turn}`,
		"edit",
		{ path: "src/a.ts", i: "Fixing the export" },
		{ text: "ok", details: { diff: "-1|old\n+1|new\n+2|more\n" } },
	);
	call(
		ctx,
		`w1${turn}`,
		"wait",
		{ jobs: ["bg_1"], i: "Waiting for the build" },
		{
			text: "done",
			details: {
				jobs: [{ id: "bg_1", type: "bash", status: "completed", label: "bun run build", durationMs: 42_000 }],
			},
		},
		42_000,
	);
	call(
		ctx,
		`m1${turn}`,
		"write",
		{ path: "agent://Main", content: "build is green", i: "Telling Main" },
		{ text: "sent", details: { message: { to: "Main", receipts: [{ to: "Main", outcome: "injected" }] } } },
	);
	call(
		ctx,
		`b2${turn}`,
		"bash",
		{ command: "bun test", i: "Running tests" },
		{ text: "pass", details: { access: "execute" } },
	);
	call(ctx, `r2${turn}`, "read", { path: "src/b.ts", i: "Reading b.ts" }, { text: "export {}" });
	ctx.presentAssistant(reply("all done")).finalized.set(true);
}

describe("Tern's work fold on the native surface", () => {
	it("gets raw tool nodes carrying intent, time, access and diff stat, with no fold row of omp's", async () => {
		const ctx = createInteractiveModeContext();
		contextDisplay(ctx).autoCollapseOlder.set(true);
		contextDisplay(ctx).autoCollapseKeepTurns.set(1);
		await using ui = await nativeShell(ctx.shell);
		workTurn(ctx, "a");
		workTurn(ctx, "b");
		ctx.presentMessage(prompt("next"));
		ctx.collapseOlderToolActivity();
		ui.surface();

		const nodes = [...ui.tern.doc(ui.sf).nodes.values()];
		expect(nodes.filter(node => node.p.role === "omp.fold-group")).toEqual([]);
		const tools = nodes.filter(node => node.k === "tool");
		// Both turns' calls stay in the document: Tern folds them itself.
		expect(tools).toHaveLength(14);
		const byKey = (key: string) => tools.find(node => node.p.key === key)!.p;
		expect(byKey("b1a")).toMatchObject({ intent: "Listing sources", took: 1_200, access: "read" });
		expect(byKey("b2a")).toMatchObject({ intent: "Running tests", access: "execute" });
		expect(byKey("r1a")).toMatchObject({ intent: "Reading a.ts", took: 1_200, access: "read" });
		expect(byKey("e1a")).toMatchObject({ intent: "Fixing the export", access: "write", meta: ["+2 −1"] });
		// A wait reads what it waited for, and its time is the wait.
		expect(byKey("w1a")).toMatchObject({ intent: "bun run build", took: 42_000 });
		// An IRC message reads its recipient.
		expect(byKey("m1a")).toMatchObject({ intent: "Main" });
		// Replies keep the roles Tern reads as chat parts.
		expect(nodes.filter(node => node.p.role === "omp.assistant").length).toBeGreaterThanOrEqual(2);
	});

	it("gets consecutive reads as one step naming their files, with their time and read access", async () => {
		const ctx = createInteractiveModeContext();
		await using ui = await nativeShell(ctx.shell);
		ctx.presentMessage(prompt("read both"));
		// The controller draws a turn's consecutive reads as one group.
		const group = ctx.presentReadGroup();
		const start = clock;
		group.updateArgs({ path: "src/a.ts", i: "Reading a.ts" }, "ra", start);
		group.updateArgs({ path: "src/b.ts:1-20", i: "Reading b.ts" }, "rb", start + 100);
		group.updateResult(
			{ content: [{ type: "text", text: "a" }], details: {}, timestamp: start + 300 } as never,
			false,
			"ra",
		);
		group.updateResult(
			{ content: [{ type: "text", text: "b" }], details: {}, timestamp: start + 800 } as never,
			false,
			"rb",
		);
		group.seal();
		ctx.presentAssistant(reply("read")).finalized.set(true);
		ui.surface();

		const reads = [...ui.tern.doc(ui.sf).nodes.values()].filter(node => node.k === "tool");
		expect(reads).toHaveLength(1);
		expect(reads[0]!.p).toMatchObject({ name: "read", intent: "a.ts, b.ts", took: 800, access: "read" });
	});
	it("keeps each tucked call one of main's own children, where Tern's work fold reads it", async () => {
		const ctx = createInteractiveModeContext();
		await using ui = await nativeShell(ctx.shell);
		workTurn(ctx, "a");
		ctx.presentMessage(prompt("next"));
		// Tucked, the calls draw compact; packed into one gapless column they would be nested
		// calls, which Tern's fold never folds.
		ctx.collapseOlderToolActivity();
		const main = ui.surface().main;
		expect(main.filter(node => node.p.role === "omp.compact")).toEqual([]);
		expect(main.filter(node => node.k === "tool")).toHaveLength(7);
	});
});
