/**
 * `features.unexpectedStopDetection: "evidence"` — the exact half.
 *
 * Two layers, no stubs in front of the rule engine: the ordered rule table is
 * driven through the real `buildStopSnapshot`, and the wiring (candidate gate,
 * continuation, progress card, semantic seam) is driven through a real
 * `AgentSession` on a mock model.
 */
import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopReason } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	buildStopSnapshot,
	evaluateStopEvidence,
	type StopEvidenceState,
	type StopSnapshot,
	type StopSnapshotInput,
} from "@oh-my-pi/pi-coding-agent/session/stop-evidence";
import * as unexpectedStopClassifier from "@oh-my-pi/pi-coding-agent/session/unexpected-stop-classifier";
import type { TodoPhase } from "@oh-my-pi/pi-coding-agent/tools/details/todo";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

// ---------------------------------------------------------------------------
// Rule-table fixtures
// ---------------------------------------------------------------------------

const REVISION = "session-1:0:0";

function assistantStop(
	overrides: {
		text?: string;
		thinking?: string;
		stopReason?: StopReason;
		errorMessage?: string;
		errorStatus?: number;
	} = {},
): AssistantMessage {
	const content: AssistantMessage["content"] = [];
	if (overrides.text !== undefined) content.push({ type: "text", text: overrides.text });
	if (overrides.thinking !== undefined) {
		content.push({ type: "thinking", thinking: overrides.thinking, thinkingSignature: "sig" });
	}
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0 } },
		stopReason: overrides.stopReason ?? "stop",
		...(overrides.errorMessage !== undefined ? { errorMessage: overrides.errorMessage } : {}),
		...(overrides.errorStatus !== undefined ? { errorStatus: overrides.errorStatus } : {}),
		timestamp: Date.now(),
	} as AssistantMessage;
}

function toolResult(toolName: string, isError: boolean): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: `call-${toolName}`,
		toolName,
		content: [{ type: "text", text: isError ? "boom" : "ok" }],
		isError,
		timestamp: Date.now(),
	} as AgentMessage;
}

function todos(statuses: TodoPhase["tasks"]): TodoPhase[] {
	return [{ name: "Phase", tasks: statuses }];
}

function snapshotOf(overrides: Partial<StopSnapshotInput> = {}): StopSnapshot {
	const message = overrides.message ?? assistantStop({ text: "Done. Nothing else is outstanding." });
	return buildStopSnapshot({
		message,
		isRecoveryCandidate: true,
		messages: [message],
		todoPhases: [],
		approval: { state: "unknown", requested: false, pending: 0 },
		hasPendingAsyncWake: false,
		willContinue: false,
		successfulYield: false,
		wrapUpRequested: false,
		abortInProgress: false,
		cancelled: false,
		agentKind: "main",
		sessionId: "session-1",
		promptGeneration: 0,
		promptSequence: 0,
		...overrides,
	});
}

function stateOf(overrides: Partial<StopEvidenceState> = {}): StopEvidenceState {
	return {
		attempts: 0,
		maxAttempts: 3,
		liveRevision: REVISION,
		steeredKeys: new Set<string>(),
		...overrides,
	};
}

describe("evidence stop screen rule table", () => {
	it("settles silently on a user abort", () => {
		const message = assistantStop({ text: "partial", stopReason: "aborted" });
		const outcome = evaluateStopEvidence(snapshotOf({ message, isRecoveryCandidate: false }), stateOf());

		expect(outcome.rule).toBe("user-abort");
		expect(outcome.action).toBe("settle");
		expect(outcome.card).toBe(false);
	});

	it("settles silently on a cancellation", () => {
		const outcome = evaluateStopEvidence(snapshotOf({ cancelled: true }), stateOf());

		expect(outcome.rule).toBe("cancelled");
		expect(outcome.action).toBe("settle");
		expect(outcome.card).toBe(false);
	});

	it("shows a card and settles on a credential failure", () => {
		const message = assistantStop({
			stopReason: "error",
			errorMessage: "MissingApiKeyError: no credential for anthropic",
			errorStatus: 401,
		});
		const snapshot = snapshotOf({ message, isRecoveryCandidate: false });
		const outcome = evaluateStopEvidence(snapshot, stateOf());

		expect(snapshot.missingCredential).toBe(true);
		expect(outcome.rule).toBe("credential-error");
		expect(outcome.action).toBe("settle");
		expect(outcome.card).toBe(true);
	});

	it("defers while a background job can still wake the session", () => {
		const message = assistantStop({ text: "Waiting on the build. Doing that now." });
		const outcome = evaluateStopEvidence(snapshotOf({ message, hasPendingAsyncWake: true }), stateOf());

		expect(outcome.rule).toBe("pending-async-wake");
		expect(outcome.action).toBe("settle");
	});

	it("settles silently once the harness has requested wrap-up", () => {
		const message = assistantStop({ text: "Same fix belongs in the eval worker. Doing that now." });
		const outcome = evaluateStopEvidence(snapshotOf({ message, wrapUpRequested: true }), stateOf(), {
			progress_state: "premature_completion",
			announces_further_work: true,
		});

		expect(outcome.rule).toBe("wrap-up-requested");
		expect(outcome.action).toBe("settle");
		expect(outcome.card).toBe(false);
	});

	it("settles a terminal answer with no open work", () => {
		const message = assistantStop({ text: "All three tests pass; the fix is complete." });
		const snapshot = snapshotOf({
			message,
			todoPhases: todos([{ content: "ship", status: "completed" }]),
		});
		const outcome = evaluateStopEvidence(snapshot, stateOf());

		expect(snapshot.isTerminalTextAssistantAnswer).toBe(true);
		expect(outcome.rule).toBe("terminal-answer");
		expect(outcome.action).toBe("settle");
		expect(outcome.card).toBe(false);
	});

	it("recommends continuation when a todo is still in progress", () => {
		const message = assistantStop({ text: "The fix is complete." });
		const snapshot = snapshotOf({
			message,
			todoPhases: todos([
				{ content: "wire the parser", status: "in_progress" },
				{ content: "write the tests", status: "pending" },
			]),
		});
		const outcome = evaluateStopEvidence(snapshot, stateOf());

		expect(snapshot.todo.counts.in_progress).toBe(1);
		expect(snapshot.todo.inProgressTitles).toEqual(["wire the parser"]);
		expect(outcome.rule).toBe("unfinished-todo");
		expect(outcome.action).toBe("continue");
		expect(outcome.card).toBe(true);
		expect(outcome.reason).toContain("wire the parser");
	});

	it("recommends continuation when the text announces further work", () => {
		const message = assistantStop({ text: "Same fix belongs in the eval worker. Doing that now." });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf());

		expect(outcome.rule).toBe("announced-further-work");
		expect(outcome.action).toBe("continue");
	});

	it("recommends continuation when the assistant promises to report back", () => {
		const message = assistantStop({ text: "I'll report back after checking the deployment." });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf());

		expect(outcome.rule).toBe("announced-further-work");
		expect(outcome.action).toBe("continue");
	});

	it("recommends continuation on a trailing ellipsis", () => {
		const message = assistantStop({ text: "Reading the config now..." });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf());

		expect(outcome.rule).toBe("announced-further-work");
		expect(outcome.action).toBe("continue");
	});

	it("treats an optional next step offered to the user as complete", () => {
		const message = assistantStop({ text: "Done. You could also run the linter if you want." });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf());

		expect(outcome.action).toBe("settle");
		expect(outcome.rule).toBe("terminal-answer");
	});

	it("recommends continuation when the turn ends on a failed tool call", () => {
		const message = assistantStop({ text: "That did not work." });
		const snapshot = snapshotOf({
			message,
			messages: [toolResult("read", false), toolResult("bash", true), message],
		});
		const outcome = evaluateStopEvidence(snapshot, stateOf());

		expect(snapshot.toolResults.map(result => result.name)).toEqual(["read", "bash"]);
		expect(outcome.rule).toBe("failed-tool-tail");
		expect(outcome.action).toBe("continue");
	});

	it("settles when a later tool call succeeded after the failure", () => {
		const message = assistantStop({ text: "Recovered and finished." });
		const snapshot = snapshotOf({
			message,
			messages: [toolResult("bash", true), toolResult("bash", false), message],
		});

		expect(evaluateStopEvidence(snapshot, stateOf()).action).toBe("settle");
	});

	it("retries a thinking-only stop silently, matching the mechanical baseline", () => {
		const message = assistantStop({ thinking: "considering" });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf());

		expect(outcome.rule).toBe("no-visible-answer");
		expect(outcome.action).toBe("continue");
		expect(outcome.card).toBe(false);
	});

	it("does not screen a turn the candidate gate rejected", () => {
		const message = assistantStop({ text: "Working on it. Doing that now." });
		const outcome = evaluateStopEvidence(snapshotOf({ message, isRecoveryCandidate: false }), stateOf());

		expect(outcome.rule).toBe("not-a-candidate");
		expect(outcome.action).toBe("settle");
	});

	it("stops at the continuation cap of three", () => {
		const message = assistantStop({ text: "Doing that now." });
		const snapshot = snapshotOf({ message });

		for (const attempts of [0, 1, 2]) {
			expect(evaluateStopEvidence(snapshot, stateOf({ attempts })).action).toBe("continue");
		}
		const capped = evaluateStopEvidence(snapshot, stateOf({ attempts: 3 }));

		expect(capped.rule).toBe("retry-cap");
		expect(capped.action).toBe("settle");
		expect(capped.card).toBe(true);
	});

	it("refuses a second steer on identical evidence at the same streak position", () => {
		const message = assistantStop({ text: "Doing that now." });
		const snapshot = snapshotOf({ message });
		const first = evaluateStopEvidence(snapshot, stateOf());
		const second = evaluateStopEvidence(snapshot, stateOf({ steeredKeys: new Set([first.steerKey]) }));

		expect(first.action).toBe("continue");
		expect(second.rule).toBe("duplicate-steer");
		expect(second.action).toBe("settle");
	});

	it("discards a decision whose snapshot is stale", () => {
		const message = assistantStop({ text: "Doing that now." });
		const outcome = evaluateStopEvidence(snapshotOf({ message }), stateOf({ liveRevision: "session-1:1:1" }));

		expect(outcome.rule).toBe("stale-snapshot");
		expect(outcome.action).toBe("settle");
	});

	it("lets an installed semantic screen veto an exact continuation", () => {
		const message = assistantStop({ text: "Doing that now." });
		const snapshot = snapshotOf({ message });

		expect(evaluateStopEvidence(snapshot, stateOf()).action).toBe("continue");
		expect(evaluateStopEvidence(snapshot, stateOf(), { progress_state: "completed_answer" }).action).toBe("settle");
	});

	it("never lets a semantic screen overrule an exact interruption", () => {
		const message = assistantStop({ text: "partial", stopReason: "aborted" });
		const outcome = evaluateStopEvidence(snapshotOf({ message, isRecoveryCandidate: false }), stateOf(), {
			progress_state: "premature_completion",
			announces_further_work: true,
		});

		expect(outcome.rule).toBe("user-abort");
		expect(outcome.action).toBe("settle");
	});
});

// ---------------------------------------------------------------------------
// Session wiring
// ---------------------------------------------------------------------------

type Harness = { session: AgentSession; tempDir: TempDir };
type SettingsOverrides = Partial<Record<string, unknown>>;

const recordToolSchema = type({ value: type("string") });
const activeHarnesses: Harness[] = [];
const sharedAuthStorage = createInMemoryAuthStorage();
sharedAuthStorage.keys.setRuntime("mock", "test-key");
sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
const sharedModelRegistry = new ModelRegistry(sharedAuthStorage);

afterAll(() => {
	sharedAuthStorage.close();
});

const recordTool: AgentTool<typeof recordToolSchema, { value: string }> = {
	name: "record",
	label: "Record",
	description: "Record a value",
	parameters: recordToolSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: `recorded:${params.value}` }],
			details: { value: params.value },
		};
	},
};

function textStop(text: string): MockResponse {
	return { content: [{ type: "text", text }], stopReason: "stop" };
}

async function createHarness(
	responses: MockResponse[],
	settingsOverrides: SettingsOverrides = {},
): Promise<Harness & { mock: MockModel }> {
	const tempDir = TempDir.createSync("@pi-evidence-stop-screen-");
	const mock = createMockModel({ responses });
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		"features.unexpectedStopDetection": "evidence",
		...settingsOverrides,
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);

	const model = getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock;
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const tools = [recordTool as AgentTool];
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
		convertToLlm,
		getToolChoice: () => session?.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const agentSession = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
	});
	const session = agentSession;
	const harness = { session: agentSession, tempDir };
	activeHarnesses.push(harness);
	return { ...harness, mock };
}

async function createDeniedApprovalHarness(): Promise<Harness & { mock: MockModel }> {
	const tempDir = TempDir.createSync("@pi-evidence-stop-screen-denied-");
	const mock = createMockModel({
		responses: [
			{
				content: [{ type: "toolCall", id: "call-denied", name: "record", arguments: { value: "blocked" } }],
				stopReason: "toolUse",
			},
			textStop("I'll run the denied action again now."),
			textStop("the denied continuation should not run"),
		],
	});
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"todo.enabled": false,
		"todo.eager": "default",
		"todo.reminders": false,
		"features.unexpectedStopDetection": "evidence",
	});
	settings.setModelRole("default", `${mock.provider}/${mock.id}`);
	const sessionManager = SessionManager.inMemory(tempDir.path());
	const runtime = new ExtensionRuntime();
	const extensionRunner = new ExtensionRunner([], runtime, tempDir.path(), sessionManager, sharedModelRegistry);
	const deniedTool: AgentTool<typeof recordToolSchema, { value: string }> = {
		...recordTool,
		async execute(toolCallId) {
			const notification = {
				sessionId: sessionManager.getSessionId(),
				toolCallId,
				toolName: "record",
			};
			extensionRunner.notifyToolApproval({ ...notification, phase: "requested" });
			extensionRunner.notifyToolApproval({ ...notification, phase: "resolved", decision: "denied" });
			throw new Error("Tool call denied by user: record");
		},
	};
	const tools = [deniedTool as AgentTool];
	const model = getBundledModel("anthropic", "claude-sonnet-4-5") ?? mock;
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
		convertToLlm,
		getToolChoice: () => session.nextToolChoiceDirective(),
		streamFn: mock.stream,
	});
	const session = new AgentSession({
		agent,
		sessionManager,
		settings,
		modelRegistry: sharedModelRegistry,
		toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
		extensionRunner,
	});
	const harness = { session, tempDir };
	activeHarnesses.push(harness);
	return { ...harness, mock };
}

function reminderMessages(messages: AgentMessage[]): AgentMessage[] {
	return messages.filter(message => {
		if (message.role !== "developer") return false;
		const text =
			(typeof message.content === "string"
				? message.content
				: message.content.find((content): content is { type: "text"; text: string } => content.type === "text")
						?.text) ?? "";
		return text.includes("You said you would continue");
	});
}

function progressCards(session: AgentSession): string[] {
	const cards: string[] = [];
	session.subscribe(event => {
		if (event.type !== "message_end") return;
		const message = event.message;
		if (message.role === "custom" && message.customType === "progress-screen") {
			cards.push(typeof message.content === "string" ? message.content : JSON.stringify(message.content));
		}
	});
	return cards;
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const harness of activeHarnesses) {
		await harness.session.dispose();
		harness.tempDir.removeSync();
	}
	activeHarnesses.length = 0;
});

describe("evidence stop screen in a session", () => {
	it("continues a text stop that announces further work, with no classifier call", async () => {
		const classifier = vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(false);
		const { session, mock } = await createHarness([
			textStop("The eval worker needs the same fix. Doing that now."),
			textStop("done now"),
		]);
		const cards = progressCards(session);

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(classifier).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(2);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain("announced-further-work");
	});

	it("continues a text stop that leaves a todo in progress", async () => {
		const { session, mock } = await createHarness([textStop("The fix is complete."), textStop("done now")], {
			"todo.enabled": true,
		});
		session.setTodoPhases([{ name: "Phase", tasks: [{ content: "wire the parser", status: "in_progress" }] }]);
		const cards = progressCards(session);
		// The steered turn finishes the todo, so the next stop is a clean answer —
		// otherwise the same unfinished-todo evidence steers again to the cap.
		session.subscribe(event => {
			if (event.type !== "message_end") return;
			if (event.message.role !== "custom" || event.message.customType !== "progress-screen") return;
			session.setTodoPhases([{ name: "Phase", tasks: [{ content: "wire the parser", status: "completed" }] }]);
		});

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(1);
		expect(cards).toHaveLength(1);
		expect(cards[0]).toContain("unfinished-todo");
	});

	it("settles a terminal answer without a continuation or a card", async () => {
		const { session, mock } = await createHarness([textStop("Done. The fix is committed and the tests pass.")]);
		const cards = progressCards(session);

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
		expect(cards).toHaveLength(0);
	});

	it("caps continuations at three and reports the cap", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { session, mock } = await createHarness([
			textStop("Doing that now."),
			textStop("Doing that now."),
			textStop("Doing that now."),
			textStop("Doing that now."),
		]);
		const cards = progressCards(session);

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(4);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(3);
		expect(cards.filter(card => card.includes("retry-cap"))).toHaveLength(1);
		expect(warn).toHaveBeenCalled();
	});

	it("hands the frozen snapshot to an installed semantic screen, which may settle the turn", async () => {
		const seen: StopSnapshot[] = [];
		const { session, mock } = await createHarness([textStop("Doing that now.")]);
		session.setStopSemanticsEvaluator(async snapshot => {
			seen.push(snapshot);
			return { progress_state: "completed_answer" };
		});

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
		expect(seen).toHaveLength(1);
		expect(seen[0]?.lastAssistantText).toBe("Doing that now.");
		expect(seen[0]?.stopReason).toBe("stop");
		expect(seen[0]?.isRecoveryCandidate).toBe(true);
		expect(seen[0]?.approvalState).toBe("unknown");
		expect(Object.isFrozen(seen[0])).toBe(true);
	});

	it("discards an abstaining semantic result after the session revision changes", async () => {
		const { session, mock } = await createHarness([
			textStop("The eval worker needs the same fix. Doing that now."),
			textStop("stale continuation must not run"),
		]);
		session.setStopSemanticsEvaluator(async () => {
			await session.sessionManager.newSession();
			return undefined;
		});

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
	});

	it("discards a stale semantic blocker without emitting its card", async () => {
		const { session, mock } = await createHarness([textStop("Doing that now.")]);
		const cards = progressCards(session);
		session.setStopSemanticsEvaluator(async () => {
			await session.sessionManager.newSession();
			return { progress_state: "genuine_blocker" };
		});

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(1);
		expect(cards).toHaveLength(0);
	});

	it("keeps a denied tool approval authoritative through the following model turn", async () => {
		const { session, mock } = await createDeniedApprovalHarness();
		const cards = progressCards(session);

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
		expect(cards).toHaveLength(0);
	});

	it("leaves mechanical mode untouched", async () => {
		const classifier = vi.spyOn(unexpectedStopClassifier, "classifyUnexpectedStop").mockResolvedValue(true);
		const { session, mock } = await createHarness([textStop("The eval worker needs the same fix. Doing that now.")], {
			"features.unexpectedStopDetection": "mechanical",
		});
		const cards = progressCards(session);

		await session.prompt("do the thing");
		await session.waitForIdle();

		expect(classifier).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
		expect(reminderMessages(session.agent.state.messages)).toHaveLength(0);
		expect(cards).toHaveLength(0);
	});
});
