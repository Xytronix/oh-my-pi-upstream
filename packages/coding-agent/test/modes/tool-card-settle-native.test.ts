/**
 * A tool card's lifecycle as Tern receives it: a card settles (the `settle`
 * op that lets Tern's retention budget evict it) once, after its final
 * content, never while it runs; the live chrome never settles; and a card
 * Tern evicted (`gone`) takes later events and changes without error.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { TspOp } from "@oh-my-pi/pi-wire";
import { initTheme } from "../../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "../helpers/mode-terminal";
import { type NativeNode, nativeShell } from "../helpers/native-shell";

/** The top-level `main` node holding the wire node `id`. */
function topLevel(ui: { get(id: string): NativeNode }, id: string): string {
	let node = ui.get(id);
	while (node.parent !== "main") {
		if (node.parent === null) throw new Error(`${id} is not under main`);
		node = ui.get(node.parent);
	}
	return node.id;
}

const settles = (ops: readonly TspOp[]): string[] => ops.flatMap(op => (op[0] === "settle" ? [op[1]] : []));

describe("tool card settle", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession;
	let mode: InteractiveMode;
	let term: ModeTerminal;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("@pi-tool-card-settle-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist in registry");
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		term = createModeTerminal({ columns: 120, rows: 32 });
		mode = new InteractiveMode(session, "test", () => {}, undefined, undefined, new EventBus(), term.frame);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		await mode?.shell.stop();
		term?.dispose();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	function startBash(id: string, command: string): PendingTool {
		const card = mode.presentToolCall({ name: "bash", args: { command }, tool: undefined, id, cwd: "/tmp" });
		card.setArgsComplete(id);
		card.setExecutionStarted(id);
		return card;
	}

	it("settles a finished card once, after its final content, and never while it runs", async () => {
		const card = startBash("call1", "echo hi");
		await using ui = await nativeShell(mode.shell);
		const block = topLevel(ui, ui.node("tool").id);
		const from = ui.tern.frames.length;

		card.updateResult({ content: [{ type: "text", text: "partial 1" }] }, true, "call1");
		card.updateResult({ content: [{ type: "text", text: "partial 2" }] }, true, "call1");
		expect(ui.node("tool").p.status).toBe("running");
		const doc = ui.tern.doc(ui.sf);
		expect(doc.settled.has(block)).toBe(false);
		expect(settles(ui.tern.opsSince(from))).toEqual([]);

		const final = ui.tern.frames.length;
		card.updateResult({ content: [{ type: "text", text: "hi" }] }, false, "call1");
		expect(ui.node("tool").p.status).toBe("done");
		expect(doc.settled.has(block)).toBe(true);
		const ops = ui.tern.opsSince(final);
		expect(settles(ops)).toEqual([block]);
		// The settle comes after every op that wrote the card's final state.
		const settleAt = ops.findIndex(op => op[0] === "settle");
		const lastWrite = ops.findLastIndex(
			op =>
				op[0] !== "settle" &&
				op[0] !== "focus" &&
				op[1] !== undefined &&
				op[1] !== null &&
				(op[1] === block || String(op[1]).startsWith(`${block}/`)),
		);
		expect(lastWrite).toBeGreaterThanOrEqual(0);
		expect(settleAt).toBeGreaterThan(lastWrite);

		// Nothing changed since: no second settle.
		const after = ui.tern.frames.length;
		ui.surface();
		expect(settles(ui.tern.opsSince(after))).toEqual([]);
		// Only top-level children of main ever settle; the dock (composer, status) never does.
		for (const id of doc.settled) expect(ui.get(id).parent).toBe("main");
	});

	it("keeps a running card live while a finished sibling settles", async () => {
		const running = startBash("run", "sleep 30");
		const done = startBash("done", "true");
		await using ui = await nativeShell(mode.shell);
		running.updateResult({ content: [{ type: "text", text: "tick" }] }, true, "run");
		done.updateResult({ content: [{ type: "text", text: "ok" }] }, false, "done");
		ui.surface();
		const doc = ui.tern.doc(ui.sf);
		const tools = [...doc.nodes.values()].filter(node => node.k === "tool");
		expect(tools).toHaveLength(2);
		const byStatus = new Map(tools.map(tool => [tool.p.status, topLevel(ui, tool.id)]));
		expect(doc.settled.has(byStatus.get("done")!)).toBe(true);
		expect(doc.settled.has(byStatus.get("running")!)).toBe(false);
	});

	it("takes events and changes for a card Tern evicted without error", async () => {
		const card = startBash("call1", "echo hi");
		const next = startBash("call2", "echo next");
		card.updateResult({ content: [{ type: "text", text: "hi" }] }, false, "call1");
		await using ui = await nativeShell(mode.shell);
		const doc = ui.tern.doc(ui.sf);
		const tools = [...doc.nodes.values()].filter(node => node.k === "tool");
		const evictedTool = tools.find(tool => tool.p.status === "done")!;
		const block = topLevel(ui, evictedTool.id);
		expect(doc.settled.has(block)).toBe(true);

		// Tern's retention drops the whole settled subtree and reports its root.
		expect(doc.apply([["del", block]])).toEqual([]);
		ui.send({ ev: "gone", sf: ui.sf, ids: [block] });
		// A late toggle or action for a node inside it (in flight before the eviction) is ignored.
		ui.send({ ev: "toggle", sf: ui.sf, id: evictedTool.id, collapsed: false });
		ui.send({ ev: "action", sf: ui.sf, id: evictedTool.id, act: "copy" });
		// A display change that would re-render every card does not resurrect or address the evicted one.
		const from = ui.tern.frames.length;
		mode.toolOutputExpanded = true;
		next.updateResult({ content: [{ type: "text", text: "next" }] }, false, "call2");
		ui.surface();
		const ops = ui.tern.opsSince(from);
		expect(ops.some(op => typeof op[1] === "string" && (op[1] === block || op[1].startsWith(`${block}/`)))).toBe(
			false,
		);
		expect(doc.nodes.has(block)).toBe(false);
		expect(ui.tern.errors).toEqual([]);
		// The surviving card still finishes and settles.
		const remaining = [...doc.nodes.values()].filter(node => node.k === "tool");
		expect(remaining).toHaveLength(1);
		expect(remaining[0]!.p.status).toBe("done");
		expect(doc.settled.has(topLevel(ui, remaining[0]!.id))).toBe(true);
	});
});
