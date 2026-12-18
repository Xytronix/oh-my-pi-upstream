import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgCompletionNotify, cfgStartupQuiet } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { ExternalAgentControls } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { closeSessionIndex, listSessionRecaps } from "@oh-my-pi/pi-coding-agent/session/session-index";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { driveTurn, elapse, flush, until, wait } from "../../helpers/fake-clock";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { transcriptText } from "../../helpers/transcript-text";
import { useControllerEnv } from "../../helpers/ucodingagen14";

useControllerEnv();

describe("EventController idle recap presentation", () => {
	it.each([
		["Where\tthings\nstand;  next step", 1],
		["\n \t", 0],
	])("presents %p as %p normalized notice(s)", (recap, count) => {
		const ctx = createInteractiveModeContext();
		const controller = new EventController(ctx);
		controller.presentIdleRecap(recap);
		expect(ctx.shell.transcript.blocks()).toHaveLength(count);
		if (count) expect(transcriptText(ctx.shell, 200)).toContain("Where things stand; next step");
		controller.dispose();
	});
});

describe("InteractiveMode Supervisor idle recap", () => {
	it("does not maintain the root behind a Supervisor worker, including while editing that worker's draft", async () => {
		using dir = TempDir.createSync("@pi-supervisor-idle-recap-");
		setAgentDir(path.join(dir.path(), "agent"));
		closeSessionIndex();
		cfgStartupQuiet.set(Settings.instance, true);
		cfgCompletionNotify.set(Settings.instance, "off");
		const recap = "Reworked the login flow; next: wire the focused token-refresh test.";
		const main = createMockModel({ handler: { content: ["Work finished."] } });
		const side = createMockModel({ handler: { content: [recap] } });
		const authStorage = await AuthStorage.create(path.join(dir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		const registry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
		const model = registry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 to exist");
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
				streamFn: main.stream,
			}),
			sessionManager: SessionManager.create(dir.path(), dir.path()),
			settings: Settings.isolated({
				"compaction.enabled": false,
				"todo.reminders": false,
				"recap.idleSeconds": 1,
			}),
			modelRegistry: registry,
			sideStreamFn: side.stream,
		});
		const mode = new InteractiveMode(session, "test");
		const agents = AgentRegistry.global();
		const unavailable = { available: false, reason: "Read-only test worker" } as const;
		const external: ExternalAgentControls = {
			capabilities: {
				steer: unavailable,
				followUp: unavailable,
				interrupt: unavailable,
				cancel: unavailable,
				resume: unavailable,
				images: unavailable,
			},
			messages: [],
			subscribe: listener => {
				listener({ type: "reset", messages: [], events: [] });
				return () => {};
			},
			readTranscript: async () => ({ text: "", newSize: 0 }),
			steer: async () => {},
			followUp: async () => {},
			resume: async () => "next",
			cancel: async () => {},
		};
		const ref = agents.register({
			id: "RemoteRecapWorker",
			displayName: "Remote worker",
			kind: "external",
			parentId: MAIN_AGENT_ID,
			parentSessionId: session.sessionId,
			session: null,
			status: "running",
			execution: { backend: "supervisor", jobId: "remote-recap", connection: "connected" },
			external,
		});
		const journal = () =>
			listSessionRecaps({ sessionIds: [session.sessionManager.getSessionId()] }).map(row => row.recap);
		try {
			await mode.init({ suppressWelcomeIntro: true });
			vi.useFakeTimers();
			await driveTurn(session, session.prompt("please work"));
			await wait(session.waitForIdle());
			await flush();
			await wait(mode.focusAgentSession(ref.id));
			mode.composer.setText("a remote draft");
			mode.composer.setText("");
			await elapse(3_000);
			expect(side.calls).toHaveLength(0);
			expect(journal()).toEqual([]);

			await wait(mode.unfocusSession());
			await elapse(1_000);
			await until(
				() => transcriptText(mode.shell, 120).includes(recap),
				"the root's recap after leaving the remote worker",
			);
			expect(side.calls).toHaveLength(1);
			expect(journal()).toEqual([recap]);
		} finally {
			vi.useRealTimers();
			if (mode.focusedAgentId) await mode.unfocusSession();
			agents.unregister(ref.id, ref);
			mode.stop();
			await session.dispose();
			authStorage.close();
			closeSessionIndex();
			HistoryStorage.close();
			AgentStorage.close();
		}
	}, 30_000);
});
