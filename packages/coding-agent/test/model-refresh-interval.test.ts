/**
 * A long-lived session must keep its model catalog current on its own: startup
 * discovery runs once, so without a periodic pass a running session shows the
 * catalog it booted with until the user runs `omp models refresh` and restarts.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const sessions: AgentSession[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

async function buildSession(settings: Settings): Promise<{
	session: AgentSession;
	refreshes: () => number;
	strategies: () => (string | undefined)[];
}> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	const mock = createMockModel({ handler: () => ({ content: ["ok"] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(authStorage);
	const refresh = vi.spyOn(registry, "refreshInBackground").mockImplementation(() => {});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: registry,
	});
	sessions.push(session);
	return {
		session,
		refreshes: () => refresh.mock.calls.length,
		strategies: () => refresh.mock.calls.map(call => call[0]),
	};
}

describe("periodic model catalog refresh", () => {
	it("re-checks provider catalogs while the session stays open", async () => {
		vi.useFakeTimers();
		const { refreshes, strategies } = await buildSession(Settings.isolated({ "models.refreshIntervalMinutes": 15 }));
		expect(refreshes()).toBe(0);

		vi.advanceTimersByTime(15 * 60_000);
		expect(refreshes()).toBe(1);
		vi.advanceTimersByTime(15 * 60_000);
		expect(refreshes()).toBe(2);
		// A cache-respecting pass would stay silent for a day: the point of the
		// interval is to ask providers what they serve now.
		expect(strategies()).toEqual(["online", "online"]);
	});

	it("stops re-checking once the session is torn down", async () => {
		vi.useFakeTimers();
		const { session, refreshes } = await buildSession(Settings.isolated({ "models.refreshIntervalMinutes": 15 }));
		vi.advanceTimersByTime(15 * 60_000);
		expect(refreshes()).toBe(1);

		session.beginDispose();
		vi.advanceTimersByTime(60 * 60_000);
		expect(refreshes()).toBe(1);
	});

	it("keeps startup-only behavior when the interval is disabled", async () => {
		vi.useFakeTimers();
		const { refreshes } = await buildSession(Settings.isolated({ "models.refreshIntervalMinutes": 0 }));

		vi.advanceTimersByTime(24 * 60 * 60_000);
		expect(refreshes()).toBe(0);
	});
});
