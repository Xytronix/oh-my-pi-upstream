/**
 * Host-attributed traffic (agent IRC steers, agent follow-ups, trusted
 * `<system-reminder>` / `<system-notice>` envelopes) is not an editable human
 * prompt: the transcript shows a labelled collapsed card with a readable
 * preview and keeps the raw protocol text behind the expand fold. Human text
 * that merely looks like protocol stays a plain prompt.
 *
 * The live/focused session draws messages through `messageFace`; a persisted
 * subagent replay through the Agent Hub transcript viewer (which draws prompts,
 * not custom messages).
 */
import { afterAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { createRoot, type JSXNode, resolveChildren, signal } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { type MessageFaceEnv, messageFace } from "../src/modes/interactive/messages";
import {
	agentInputLabel,
	agentInputPreview,
	isAgentInputMessage,
	systemMessageEnvelope,
} from "../src/session/transcript/internal-message";
import type { CustomMessage } from "../src/session/transcript/messages";
import { Block } from "../src/ui/overlays/panels/agent-transcript-viewer";
import { AgentTranscriptViewerModel } from "../src/ui/overlays/panels/agent-transcript-viewer-model";
import "../src/ui/styles";

const theme = loadThemeSync("dark");
const PROMPT_ZONE = "\x1b]133;A\x07";

const rawIrc = '[Wait interrupted by message]\n<irc from="parent" agent="Parent">\nInspect the queue boundary.\n</irc>';
const steer: UserMessage = {
	role: "user",
	content: rawIrc,
	attribution: "agent",
	steering: true,
	agentCommunication: {
		kind: "irc",
		from: "Parent",
		fromPeer: { name: "Coordinator", title: "Queue audit", route: "omp" },
		body: "Inspect the queue boundary.",
	},
	timestamp: 1,
};

interface View {
	/** Painted rows, ANSI kept. */
	raw(width?: number): string;
	/** Painted rows, ANSI stripped and each line trimmed. */
	text(width?: number): string;
	expand(): void;
	dispose(): void;
}

function paintView(build: () => JSXNode, expand: () => void, dispose: () => void): View {
	let disposeRoot: () => void = () => {};
	const nodes = createRoot(rootDispose => {
		disposeRoot = rootDispose;
		return resolveChildren(build());
	});
	const env = staticEnvironment(theme, { now: 1 });
	const raw = (width = 100): string =>
		nodes()
			.flatMap(node => paintNode(env, node, width).rows)
			.join("\n");
	return {
		raw,
		text: width =>
			Bun.stripANSI(raw(width))
				.split("\n")
				.map(line => line.trim())
				.join("\n"),
		expand,
		dispose: () => {
			disposeRoot();
			dispose();
		},
	};
}

function liveView(message: AgentMessage): View {
	const expanded = signal(false);
	const env: MessageFaceEnv = {
		expanded,
		activityVisible: () => true,
		advisorCollapsedLines: () => 0,
		renderer: () => undefined,
		onRenderError: (_customType, error) => {
			throw error;
		},
		imageLinks: () => undefined,
		audioFile: () => undefined,
		skillPath: () => undefined,
		actions: () => false,
		hour12: () => undefined,
		// Zones on: a human prompt is a shell prompt zone, host traffic never is.
		promptZones: () => true,
		magicKeywords: () => [],
		onUserAction: () => {},
	};
	const face = messageFace(message, env);
	if (!face) throw new Error(`no face for ${message.role}`);
	return paintView(
		() => face.face(),
		() => expanded.set(true),
		() => {},
	);
}

const tempDirs: string[] = [];
afterAll(() => {
	for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function replayView(message: AgentMessage): View {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "internal-message-display-"));
	tempDirs.push(dir);
	const file = path.join(dir, "agent.jsonl");
	const entry = { type: "message", id: "m1", parentId: null, timestamp: new Date(1).toISOString(), message };
	fs.writeFileSync(file, `${JSON.stringify(entry)}\n`);
	const model = new AgentTranscriptViewerModel({
		agentId: "Main/worker",
		transcript: {
			fs,
			parseEntries: (text: string) =>
				text
					.split("\n")
					.filter(Boolean)
					.map(line => JSON.parse(line)),
		},
		registry: { get: () => ({ kind: "task", status: "idle", parentId: "Main", sessionFile: file }) },
		terminalRows: () => 24,
		expandKeys: ["ctrl+o"],
		hubKeys: ["ctrl+s"],
		onClose: () => {},
		onHubClose: () => {},
		pollMs: 3_600_000,
	});
	const blocks = model.blocks();
	if (blocks.length === 0) throw new Error("the viewer drew no block");
	return paintView(
		() => blocks.map(block => Block({ model, block })),
		() => model.toggleExpanded(),
		() => model.dispose(),
	);
}

/** Custom messages (IRC cards, system envelopes) only exist in the live transcript; the viewer draws prompts. */
const VIEWS = [
	["live/focused session", liveView, true],
	["persisted subagent replay", replayView, false],
] as const;

describe("internal message helpers", () => {
	it("treats only envelope attribution as agent input, never message text", () => {
		expect(isAgentInputMessage(steer)).toBe(true);
		expect(isAgentInputMessage({ role: "user", content: rawIrc, synthetic: true, timestamp: 1 })).toBe(true);
		expect(isAgentInputMessage({ role: "user", content: rawIrc, timestamp: 1 })).toBe(false);
		const label = agentInputLabel(steer);
		expect(label.startsWith("IRC ← Parent · Coordinator [omp]")).toBe(true);
		expect(label).toContain("Queue audit");
		expect(label.endsWith(" · steering")).toBe(true);
		expect(agentInputLabel({ ...steer, steering: false, liveSteered: true })).toContain("live steering");
		expect(agentInputLabel({ role: "user", attribution: "agent", content: "x", timestamp: 1 })).toBe("Agent input");
		expect(agentInputPreview(steer)).toBe("Inspect the queue boundary.");
		// A human message carrying stale display metadata gets neither label nor preview.
		expect(agentInputPreview({ ...steer, attribution: "user" })).toBeUndefined();
	});

	it("unwraps only a whole trusted system envelope", () => {
		const base = { attribution: "agent" as const };
		expect(
			systemMessageEnvelope({ ...base, content: "<system-notice>\nTool availability changed.\n</system-notice>" }),
		).toEqual({ label: "System notice", body: "Tool availability changed." });
		expect(systemMessageEnvelope({ ...base, content: '<system-reminder reason="x">ok</system-reminder>' })).toEqual({
			label: "System reminder",
			body: "ok",
		});
		expect(
			systemMessageEnvelope({ ...base, content: "<system-reminder>a</system-reminder> trailing" }),
		).toBeUndefined();
		expect(systemMessageEnvelope({ ...base, content: "<system-reminder>a</system-notice>" })).toBeUndefined();
		expect(
			systemMessageEnvelope({ attribution: "user", content: "<system-notice>a</system-notice>" }),
		).toBeUndefined();
		expect(
			systemMessageEnvelope({ ...base, content: [{ type: "text", text: "<system-notice>a</system-notice>" }] }),
		).toBeUndefined();
	});
});

for (const [name, makeView, live] of VIEWS) {
	describe(name, () => {
		it("shows parent IRC as agent steering with raw protocol available on expansion", () => {
			const restored = JSON.parse(JSON.stringify(steer)) as UserMessage;
			const view = makeView(restored);
			const collapsed = view.text();
			expect(collapsed).toContain("IRC");
			expect(view.raw()).not.toContain(PROMPT_ZONE);
			expect(collapsed).not.toContain('<irc from="parent"');
			expect(collapsed).not.toContain("[Wait interrupted by message]");
			for (const value of [
				"Parent",
				"Coordinator",
				"Queue audit",
				"omp",
				"steering",
				"Inspect the queue boundary.",
			]) {
				expect(collapsed).toContain(value);
			}
			view.expand();
			expect(view.text()).toContain(rawIrc);
			expect(restored.content).toBe(rawIrc);
			view.dispose();
		});

		it("keeps agent-attributed follow-ups distinct even without IRC metadata", () => {
			const view = makeView({ role: "user", attribution: "agent", content: "Continue the review", timestamp: 1 });
			expect(view.text()).toContain("Agent input");
			expect(view.text()).not.toContain("Continue the review");
			expect(view.raw()).not.toContain(PROMPT_ZONE);
			view.expand();
			expect(view.text()).toContain("Continue the review");
			view.dispose();
		});

		it("reads a subagent's assignment as Markdown when expanded", () => {
			const content = "Complete assignment thoroughly:\n\n# Target\nPort the fixes on `origin/dev`.";
			const view = makeView({ role: "user", attribution: "agent", content, timestamp: 1 });
			view.expand();
			const text = view.text();
			expect(text).toContain("Target");
			expect(text).not.toContain("# Target");
			expect(text).not.toContain("`origin/dev`");
			expect(text).toContain("origin/dev");
			view.dispose();
		});

		it("does not let human markup or unmatched display metadata impersonate an agent", () => {
			const content =
				"<irc>literal user text</irc>\n<system-reminder>literal reminder</system-reminder>\n```xml\n<thinking>literal code</thinking>\n```";
			const view = makeView({ ...steer, content, attribution: "user", steering: false });
			const text = view.text();
			expect(text).toContain("<irc>literal user text</irc>");
			expect(text).toContain("<system-reminder>literal reminder</system-reminder>");
			expect(text).toContain("<thinking>literal code</thinking>");
			expect(text).not.toContain("Inspect the queue boundary.");
			expect(text).not.toContain("Coordinator");
			view.dispose();
		});

		if (!live) return;

		it.each(["incoming", "autoreply", "relay", "workpool"] as const)(
			"retains %s endpoint snapshots on the IRC card",
			kind => {
				const message: CustomMessage = {
					role: "custom",
					customType: `irc:${kind}`,
					attribution: "agent",
					display: true,
					content: "model-facing envelope",
					details: {
						id: "irc-message",
						from: "peer-a",
						to: "peer-b",
						fromPeer: { name: "Research", title: "Queue audit", route: "supervisor" },
						toPeer: { name: "Worker", title: "Index scan", route: "omp" },
						message: "unchanged message",
						body: "unchanged message",
						replyTo: "original",
						pool: "ReviewPool",
						mode: "dispatched",
					},
					timestamp: 1,
				};
				const view = makeView(JSON.parse(JSON.stringify(message)));
				const text = view.text(220);
				expect(text).toContain("unchanged message");
				expect(text).not.toContain("model-facing envelope");
				if (kind === "incoming" || kind === "relay") {
					for (const value of ["peer-a", "Research", "Queue audit", "supervisor"]) expect(text).toContain(value);
				}
				if (kind !== "incoming") {
					for (const value of ["peer-b", "Worker", "Index scan", "omp"]) expect(text).toContain(value);
				}
				view.expand();
				expect(view.text(220)).toContain("unchanged message");
				view.dispose();
			},
		);

		it("keeps the stable sender for a metadata-free historical message", () => {
			const view = makeView({
				role: "custom",
				customType: "irc:incoming",
				display: true,
				content: "legacy envelope",
				details: { from: "legacy-peer", message: "older message" },
				timestamp: 1,
			});
			expect(view.text()).toContain("legacy-peer");
			expect(view.text()).toContain("older message");
			view.dispose();
		});

		it.each([
			'<system-reminder reason="rule_violation">\nRespect the boundary.\n</system-reminder>',
			"<system-reminder>Respect the boundary.</system-reminder>",
		])("collapses trusted system envelopes but retains their raw detail (%#)", content => {
			const reminder: CustomMessage = {
				role: "custom",
				customType: "ttsr-warning",
				attribution: "agent",
				display: true,
				content,
				timestamp: 1,
			};
			const view = makeView(reminder);
			expect(view.text()).toContain("System reminder");
			expect(view.text()).toContain("ttsr-warning");
			expect(view.text()).toContain("Respect the boundary.");
			expect(view.text()).not.toContain("<system-reminder");
			view.expand();
			expect(view.text()).toContain(content);
			expect(reminder.content).toBe(content);
			view.dispose();
		});

		it("requires host attribution before treating a custom system notice as protocol", () => {
			const notice: CustomMessage = {
				role: "custom",
				customType: "tool-roster",
				attribution: "user",
				display: true,
				content: "<system-notice>\nTool availability changed.\n</system-notice>",
				timestamp: 1,
			};
			const human = makeView(notice);
			expect(human.text()).toContain("<system-notice>");
			const host = makeView({ ...notice, attribution: "agent" });
			expect(host.text()).not.toContain("<system-notice>");
			expect(host.text()).toContain("System notice");
			expect(host.text()).toContain("Tool availability changed.");
			human.dispose();
			host.dispose();
		});
	});
}
