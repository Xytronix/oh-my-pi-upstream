import { expect, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	DecisionBackend,
	DecisionCallContext,
	DecisionEntryContext,
	DecisionQuestionResult,
	DecisionRequest,
	DecisionResult,
} from "../../src/decision";
import {
	applyContextConsumers,
	selectRetrievedContext,
	type RetrievedContextCandidate,
} from "../../src/decision/context-consumers";
import { Settings } from "../../src/config/settings";

function scriptedBackend(answerFor: (questionId: string) => number): DecisionBackend {
	return {
		id: "typesafe",
		modelVersion: "fixture",
		capabilities: {
			choice: true,
			score: true,
			noul: true,
			maxChoiceOptions: 255,
			maxScoreLevels: 10,
			batch: true,
			maxStateBytes: 1_000_000,
			confidenceKind: "distribution",
		},
		status: () => ({
			id: "typesafe",
			configured: true,
			availability: "available",
			breaker: "closed",
			callsThisSession: 0,
			spendThisSessionUsd: 0,
		}),
		evaluate: async (request: DecisionRequest, _context: DecisionCallContext): Promise<DecisionResult> => {
			const results: Record<string, DecisionQuestionResult> = {};
			for (const question of request.questions) {
				results[question.id] = {
					questionId: question.id,
					version: question.version,
					abstained: false,
					answer: { kind: "noul", noul: answerFor(question.id), confidenceKind: "none" },
				};
			}
			return {
				contractVersion: 1,
				results,
				timing: { startedAtMs: 0, durationMs: 0, deadlineMs: 1_500, timedOut: false },
				provenance: {
					backend: "typesafe",
					modelVersion: "fixture",
					policyVersion: 1,
					snapshotId: request.state.snapshotId,
					workspaceId: request.state.workspaceId,
					permissionScopeId: request.state.permissionScopeId,
					cacheHit: false,
					attempts: 1,
				},
			};
		},
	};
}

function entry(settings: Settings, backend: DecisionBackend): DecisionEntryContext {
	const snapshot = {
		snapshotId: "session:0:0:0",
		workspaceId: "fixture-session",
		permissionScopeId: String(settings.revision),
		generation: 0,
		sequence: 0,
	};
	return {
		settings,
		sessionId: "fixture-session",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
		currentSnapshot: () => snapshot,
	};
}

function text(content: string): { type: "text"; text: string } {
	return { type: "text", text: content };
}

function user(content: string): AgentMessage {
	return { role: "user", content, timestamp: 1 };
}

function assistant(id: string): AgentMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name: "read", arguments: {} }],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: 2,
	};
}

function result(id: string, isError = false): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [text(isError ? "permission denied" : "file contents")],
		isError,
		timestamp: 3,
	};
}

function custom(customType: string, content: string, attribution: "agent" | "user" = "agent"): AgentMessage {
	return { role: "custom", customType, content, display: false, attribution, timestamp: 4 };
}

test("disabled consumers leave protected history and do not call a backend", async () => {
	let calls = 0;
	const backend = scriptedBackend(() => {
		calls++;
		return 0;
	});
	const settings = Settings.isolated({ "decision.backend": "typesafe" });
	const source: AgentMessage[] = [
		user("inspect the project"),
		assistant("call-1"),
		result("call-1", true),
		custom("decision-skill-hint", "optional hint"),
		custom("unknown-context", "must remain"),
	];
	const output = await applyContextConsumers(source, entry(settings, backend));
	expect(output).toBe(source);
	expect(calls).toBe(0);
});

test("automatic context selection omits only the evaluated optional recall candidate", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.contextSelect.mode": "automatic" });
	const candidates: RetrievedContextCandidate[] = [
		{ id: "memory:relevant", text: "debugging authentication is relevant" },
		{ id: "memory:irrelevant", text: "unrelated cooking recipe" },
		{ id: "memory:unknown", text: "unknown content remains" },
	];
	const selected = await selectRetrievedContext(
		candidates,
		"debug the authentication failure",
		entry(
			settings,
			scriptedBackend(questionId => (questionId.includes("irrelevant") ? 0 : 1)),
		),
	);
	expect(selected?.appliedIds).toEqual(["memory:relevant", "memory:unknown"]);
});

test("tool-result triage suggests exact error ids without changing raw paired results", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.toolResultTriage.mode": "suggest" });
	const source: AgentMessage[] = [
		user("inspect"),
		assistant("call-error"),
		result("call-error", true),
		assistant("call-ok"),
		result("call-ok"),
	];
	const output = await applyContextConsumers(
		source,
		entry(
			settings,
			scriptedBackend(questionId => (questionId.includes("call-error") ? 1 : 0)),
		),
	);
	const notice = output.at(-1);
	expect(notice).toMatchObject({ role: "custom", customType: "decision-tool-result-triage" });
	expect(String(notice && notice.role === "custom" ? notice.content : "")).toContain("call-error");
	expect(output[2]).toBe(source[2]);
	expect(output[4]).toBe(source[4]);
});

test("injection screening adds an advisory while preserving the instruction-like tool evidence", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.injectionScreen.mode": "suggest" });
	const source: AgentMessage[] = [user("summarize"), assistant("call-9"), result("call-9")];
	const output = await applyContextConsumers(
		source,
		entry(
			settings,
			scriptedBackend(() => 1),
		),
	);
	const notice = output.at(-1);
	expect(notice).toMatchObject({ role: "custom", customType: "decision-injection-screen" });
	expect(String(notice && notice.role === "custom" ? notice.content : "")).toContain("call-9");
	expect(output[2]).toBe(source[2]);
});

test("cancellation leaves the original context untouched", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.toolResultTriage.mode": "suggest" });
	const controller = new AbortController();
	controller.abort();
	const source: AgentMessage[] = [user("inspect"), assistant("call-1"), result("call-1", true)];
	const output = await applyContextConsumers(
		source,
		entry(
			settings,
			scriptedBackend(() => 1),
		),
		controller.signal,
	);
	expect(output).toBe(source);
});

test("retrieved contradictions remain selected when the model would otherwise drop them", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.contextSelect.mode": "automatic" });
	const candidates: RetrievedContextCandidate[] = [
		{ id: "memory:relevant", text: "relevant evidence" },
		{ id: "memory:contradiction", text: "contradictory evidence", contradicting: true },
		{ id: "memory:irrelevant", text: "unrelated evidence" },
	];
	const selected = await selectRetrievedContext(
		candidates,
		"debug authentication",
		entry(
			settings,
			scriptedBackend(questionId => (questionId.endsWith("memory:relevant") ? 1 : 0)),
		),
	);
	expect(selected?.appliedIds).toEqual(["memory:relevant", "memory:contradiction"]);
});

test("clean tool output does not trigger an injection warning", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.injectionScreen.mode": "suggest" });
	const source = [user("inspect"), assistant("ordinary"), result("ordinary")];
	expect(
		await applyContextConsumers(
			source,
			entry(
				settings,
				scriptedBackend(() => 0.05),
			),
		),
	).toBe(source);
});

test("unexamined recalled tails cannot be discarded", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.contextSelect.mode": "automatic" });
	const selection = await selectRetrievedContext(
		[
			{ id: "long", text: "background ".repeat(200) + "critical counterevidence" },
			{ id: "unrelated", text: "a cooking recipe" },
		],
		"debug authentication",
		entry(
			settings,
			scriptedBackend(() => 0),
		),
	);
	expect(selection?.appliedIds).toEqual(["long"]);
	expect(selection?.omittedIds).toEqual(["unrelated"]);
});

test("overlong result identifiers cannot hang or overflow an advisory", async () => {
	const settings = Settings.isolated({ "decision.backend": "typesafe", "decision.injectionScreen.mode": "suggest" });
	const id = "x".repeat(5_000);
	const source = [user("inspect"), assistant(id), result(id)];
	const output = await applyContextConsumers(
		source,
		entry(
			settings,
			scriptedBackend(() => 1),
		),
	);
	const notice = output.at(-1);
	expect(notice?.role).toBe("custom");
	if (notice?.role !== "custom") throw new Error("Expected an advisory");
	expect(Buffer.byteLength(String(notice.content))).toBeLessThan(4_096);
	expect(output[2]).toBe(source[2]);
});

for (const [label, query] of [
	["empty", "   "],
	["overlong", "requested context ".repeat(200)],
] as const) {
	test(`${label} recall queries retain evidence instead of applying partial judgments`, async () => {
		const settings = Settings.isolated({
			"decision.backend": "typesafe",
			"decision.contextSelect.mode": "automatic",
		});
		const selection = await selectRetrievedContext(
			[{ id: "evidence", text: "Evidence required by the complete user request" }],
			query,
			entry(
				settings,
				scriptedBackend(() => 0),
			),
		);
		expect(selection).toBeUndefined();
	});
}
