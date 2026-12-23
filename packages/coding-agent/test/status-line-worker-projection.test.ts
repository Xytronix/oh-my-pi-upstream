/**
 * An inspected external worker must not borrow the root session's model, cost,
 * context, or runtime. Once execution status, duration, and history metrics are
 * confirmed, the bar shows that worker's identity, outcome, and frozen duration.
 * Returning the status line to the root session clears the projection.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentRecordLike } from "@oh-my-pi/pi-coding-agent/registry/agent-hub-types";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";

beforeAll(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
});

afterEach(() => {
	disposeStatusLines();
	vi.restoreAllMocks();
});

afterAll(() => {
	resetSettingsForTest();
});

function makeSession() {
	// A complete enough model: the root bar reads `input` and `provider` for the compaction gauge.
	const model = {
		id: "root-native-model",
		name: "root-native-model",
		provider: "test",
		input: ["text"],
		contextWindow: 200_000,
	};
	return statusSession({
		state: { messages: [], model },
		model,
		isStreaming: true,
		getContextUsage: () => ({ tokens: 111_111, contextWindow: 200_000 }),
		sessionManager: {
			getSessionName: () => "root session",
			getUsageStatistics: () => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				orchestrationInput: 0,
				orchestrationOutput: 0,
				premiumRequests: 0,
				cost: 9.99,
			}),
		},
	});
}

function externalWorker(): AgentRecordLike {
	return {
		id: "sub_remote",
		displayName: "Remote reviewer",
		kind: "external",
		status: "running",
		session: null,
		sessionFile: null,
		createdAt: 1,
		lastActivity: 1,
		execution: { backend: "supervisor", jobId: "job-1", connection: "connected" },
	};
}

describe("status line worker projection", () => {
	it("hides root telemetry until the external outcome is confirmed, then setSession clears it", () => {
		const session = makeSession();
		let now = 1_700_000_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const component = statusLine(session, {
			preset: "custom",
			leftSegments: ["pi", "model", "status", "cost", "context_total", "time_spent"],
			rightSegments: [],
		});
		component.markActivityStart();
		now += 10_000;

		const worker = externalWorker();
		component.setWorker(worker);
		const unknown = lineText(component, 240);
		expect(unknown).toContain("Remote reviewer");
		expect(unknown).not.toContain("root-native-model");
		expect(unknown).not.toContain("9.99");
		expect(unknown).not.toContain("200K");
		expect(unknown).not.toMatch(/\b10s\b/);

		worker.status = "idle";
		worker.execution = {
			backend: "supervisor",
			jobId: "job-1",
			connection: "connected",
			machine: "box-a",
			model: "ext-sonnet",
			status: "timed_out",
			durationMs: 125_000,
		};
		worker.history = {
			metrics: {
				tokens: 20,
				requests: 1,
				tools: 0,
				cost: 1.25,
				durationMs: 999_000,
				contextTokens: 400,
				contextWindow: 8_000,
			},
		};
		component.setWorker(worker);
		const confirmed = lineText(component, 240);
		expect(confirmed).toContain("Remote reviewer");
		expect(confirmed).toContain("ext-sonnet");
		expect(confirmed).toContain("box-a");
		expect(confirmed).toContain("timed_out");
		expect(confirmed).toContain("2m5s");
		expect(confirmed).toContain("$1.25");
		expect(confirmed).toContain("400 context");
		expect(confirmed).not.toContain("root-native-model");
		expect(confirmed).not.toContain("9.99");
		expect(confirmed).not.toContain("200K");
		expect(confirmed).not.toMatch(/\b10s\b/);
		expect(confirmed).not.toContain("16m");

		component.setSession(session);
		const root = lineText(component, 240);
		expect(root).toContain("root-native-model");
		expect(root).toContain("9.99");
		expect(root).toContain("200K");
		// The root activity clock (upstream formats whole seconds).
		expect(root).toMatch(/\b10s\b/);
		expect(root).not.toContain("Remote reviewer");
		expect(root).not.toContain("ext-sonnet");
		expect(root).not.toContain("timed_out");
		expect(root).not.toContain("$1.25");
		expect(root).not.toContain("2m5s");
		expect(root).not.toContain("400 context");
	});
});
