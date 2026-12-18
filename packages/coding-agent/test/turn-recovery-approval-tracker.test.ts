/**
 * The per-turn approval tracker behind the evidence stop screen.
 *
 * `tool_approval_requested`/`tool_approval_resolved` are notification-only, so
 * the tracker pairs them itself. Both halves are exercised for real: the
 * request/resolve pair is driven through `ExtensionToolWrapper`'s own approval
 * gate, and the resulting state is fed to the real rule engine.
 */
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { ApprovalTracker, type ToolApprovalNotification } from "@oh-my-pi/pi-coding-agent/session/approval-tracker";
import {
	buildStopSnapshot,
	evaluateStopEvidence,
	type StopEvidenceOutcome,
} from "@oh-my-pi/pi-coding-agent/session/stop-evidence";

const REVISION = "session-1:0:0";

function assistantAnswer(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, total: 0 } },
		stopReason: "stop",
		timestamp: Date.now(),
	} as AssistantMessage;
}

/** Screen a stop whose only interesting evidence is the approval window. */
function screen(tracker: ApprovalTracker, options: { failedTool?: boolean; text?: string } = {}): StopEvidenceOutcome {
	const message = assistantAnswer(options.text ?? "I stopped here. Doing that now.");
	const failure = {
		role: "toolResult" as const,
		toolCallId: "call-bash",
		toolName: "bash",
		content: [{ type: "text" as const, text: "boom" }],
		isError: true,
		timestamp: Date.now(),
	};
	const snapshot = buildStopSnapshot({
		message,
		isRecoveryCandidate: true,
		messages: options.failedTool ? [failure, message] : [message],
		todoPhases: [],
		approval: tracker.snapshot(),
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
	});
	return evaluateStopEvidence(snapshot, {
		attempts: 0,
		maxAttempts: 3,
		liveRevision: REVISION,
		steeredKeys: new Set<string>(),
	});
}

describe("approval tracker", () => {
	it("reports an unresolved request as pending and silences the screen", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");

		expect(tracker.state()).toBe("pending");
		expect(screen(tracker).rule).toBe("awaiting-approval");
		expect(screen(tracker).action).toBe("settle");
	});

	it("keeps a still-pending request across the turn boundary", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.resetForTurn();

		expect(tracker.snapshot()).toEqual({ state: "pending", requested: true, pending: 1 });
	});

	it("silences the screen after a denial", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.noteResolved("call-1", "denied");

		expect(tracker.state()).toBe("denied");
		expect(screen(tracker).rule).toBe("approval-denied");
		expect(screen(tracker).action).toBe("settle");
	});

	it("never continues after a cancelled approval", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.noteResolved("call-1", "cancelled");

		expect(tracker.state()).toBe("cancelled");
		expect(screen(tracker).rule).toBe("approval-cancelled");
		expect(screen(tracker).action).toBe("settle");
	});

	it("treats an unpairable resolution as pending rather than a clean approval", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.resetForTurn();
		// The decision lands after the boundary the tracker reset on: the pairing
		// is lost, so the window must stay conservative.
		tracker.noteResolved("call-1", "approved");
		tracker.noteResolved("call-2", "unknown");

		expect(tracker.snapshot()).toEqual({ state: "unknown", requested: true, pending: 0 });
		expect(screen(tracker).rule).toBe("awaiting-approval");
	});

	it("lets the screen speak when an approved call then failed", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.noteResolved("call-1", "approved");

		expect(tracker.state()).toBe("approved");
		const outcome = screen(tracker, { failedTool: true, text: "That did not work." });

		expect(outcome.rule).toBe("failed-tool-tail");
		expect(outcome.action).toBe("continue");
	});

	it("does not gate a turn with no approval activity", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.noteResolved("call-1", "approved");
		tracker.resetForTurn();

		expect(tracker.snapshot()).toEqual({ state: "unknown", requested: false, pending: 0 });
		expect(screen(tracker).action).toBe("continue");
	});

	it("reports a session teardown with a pending approval as a cancellation", () => {
		const tracker = new ApprovalTracker();
		tracker.noteRequested("call-1");
		tracker.noteCancelled();

		expect(tracker.state()).toBe("cancelled");
	});

	it("stays quiet when a teardown finds no approval activity", () => {
		const tracker = new ApprovalTracker();
		tracker.noteCancelled();

		expect(tracker.snapshot()).toEqual({ state: "unknown", requested: false, pending: 0 });
	});
});

// ---------------------------------------------------------------------------
// The wrapper's approval gate feeds the tracker
// ---------------------------------------------------------------------------

function approvalTool(): AgentTool & { executeCalls: number } {
	const tool = {
		name: "bash",
		label: "bash",
		description: "Fake bash",
		approval: "exec",
		parameters: type({ "command?": "string" }),
		executeCalls: 0,
		async execute() {
			tool.executeCalls++;
			return { content: [{ type: "text" as const, text: "ok" }] };
		},
	};
	return tool as unknown as AgentTool & { executeCalls: number };
}

function trackingRunner(
	tracker: ApprovalTracker,
	select: (prompt: string, options: string[]) => Promise<string>,
): ExtensionRunner {
	return {
		hasHandlers: () => false,
		approvalBroker: new ApprovalBroker({
			hasHandlers: () => false,
			emit: async () => {},
			records: () => SessionManager.inMemory(),
		}),
		consumeToolCallEmitted: () => false,
		hasUI: () => true,
		sessionId: "approval-tracker-test",
		getUIContext: () => ({ select }),
		waitForToolApprovalPreview: async () => {},
		notifyToolApproval: (notification: ToolApprovalNotification) => {
			if (notification.phase === "requested") {
				tracker.noteRequested(notification.toolCallId);
				return;
			}
			tracker.noteResolved(notification.toolCallId, notification.decision ?? "unknown");
		},
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
}

const promptSettings = Settings.isolated({
	"tools.approvalMode": "always-ask",
	"tools.approval": { bash: "prompt" },
});

describe("wrapper approval gate", () => {
	it("records an approval and runs the tool", async () => {
		const tracker = new ApprovalTracker();
		const tool = approvalTool();
		const wrapped = new ExtensionToolWrapper(
			tool,
			trackingRunner(tracker, async () => "Approve"),
		) as unknown as AgentTool;

		await wrapped.execute(
			"call-1",
			{ command: "echo hi" },
			undefined,
			undefined as never,
			{
				settings: promptSettings,
			} as never,
		);

		expect(tool.executeCalls).toBe(1);
		expect(tracker.snapshot()).toEqual({ state: "approved", requested: true, pending: 0 });
	});

	it("records a denial and blocks the tool", async () => {
		const tracker = new ApprovalTracker();
		const tool = approvalTool();
		const wrapped = new ExtensionToolWrapper(
			tool,
			trackingRunner(tracker, async () => "Deny"),
		) as unknown as AgentTool;

		await expect(
			wrapped.execute(
				"call-1",
				{ command: "echo hi" },
				undefined,
				undefined as never,
				{
					settings: promptSettings,
				} as never,
			),
		).rejects.toThrow(/denied by user/);

		expect(tool.executeCalls).toBe(0);
		expect(tracker.state()).toBe("denied");
		expect(screen(tracker).rule).toBe("approval-denied");
	});

	it("records an aborted prompt as a cancellation", async () => {
		const tracker = new ApprovalTracker();
		const tool = approvalTool();
		const wrapped = new ExtensionToolWrapper(
			tool,
			trackingRunner(tracker, async () => {
				throw new Error("approval aborted");
			}),
		) as unknown as AgentTool;

		await expect(
			wrapped.execute(
				"call-1",
				{ command: "echo hi" },
				undefined,
				undefined as never,
				{
					settings: promptSettings,
				} as never,
			),
		).rejects.toThrow(/approval aborted/);

		expect(tool.executeCalls).toBe(0);
		expect(tracker.state()).toBe("cancelled");
		expect(screen(tracker).rule).toBe("approval-cancelled");
	});
});
