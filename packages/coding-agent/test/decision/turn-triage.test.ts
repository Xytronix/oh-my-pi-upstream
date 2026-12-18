import { afterEach, expect, test, vi } from "bun:test";
import { Effort } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { classifyDifficulty, type ClassifyDifficultyDeps } from "../../src/auto-thinking/classifier";
import { Settings } from "../../src/config/settings";
import { deterministicBackend } from "../../src/decision/deterministic-backend";
import { buildDecisionResult } from "../../src/decision/result";
import type { DecisionBackend, DecisionLogRecord, DecisionRequest } from "../../src/decision/types";
import { buildTurnTriageContext } from "../../src/decision/turn-triage";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { cfgDecisionTurnTriageDeadlineMs, cfgDecisionTurnTriageMode } from "../../src/decision/settings";

afterEach(() => vi.restoreAllMocks());

function fixture(
	options: {
		mode?: "automatic" | "suggest" | "shadow";
		effort?: string;
		kind?: string;
		clarify?: number;
		abstain?: boolean;
		max?: "max" | "xhigh";
	} = {},
) {
	const requests: DecisionRequest[] = [];
	const logs: Array<{ type: string; data: unknown }> = [];
	const hints: string[] = [];
	const logged = Promise.withResolvers<void>();
	const model = {
		...getBundledModel("anthropic", "claude-sonnet-4-6")!,
		thinking: { mode: "effort" as const, efforts: [Effort.Low, Effort.High, Effort.Max] },
	};
	const settings = Settings.isolated({
		modelRoles: { judge: "typesafe/jev-latest" },
		"providers.autoThinkingMaxEffort": options.max ?? "xhigh",
		"decision.backend": "typesafe",
		"decision.turnTriage.mode": options.mode ?? "automatic",
	});
	const backend: DecisionBackend = {
		...deterministicBackend,
		id: "typesafe",
		modelVersion: "triage-fixture",
		capabilities: { ...deterministicBackend.capabilities, noul: true, confidenceKind: "distribution" },
		evaluate: async (request, ctx) => {
			requests.push(request);
			const results = Object.fromEntries(
				request.questions.map(question => {
					const candidateId =
						question.id === "reasoning_depth_needed"
							? (options.effort ?? "max")
							: (options.kind ?? "architecture");
					return [
						question.id,
						{
							questionId: question.id,
							version: question.version,
							abstained: !!options.abstain,
							...(options.abstain
								? { abstainReason: "unsupported-by-backend" as const }
								: {
										answer:
											question.kind === "noul"
												? {
														kind: "noul" as const,
														noul: options.clarify ?? 0,
														confidenceKind: "none" as const,
													}
												: {
														kind: "choice" as const,
														candidateId,
														confidence: 1,
														confidenceKind: "distribution" as const,
														probabilities: { [candidateId]: 1 },
													},
									}),
						},
					];
				}),
			);
			return buildDecisionResult({
				request,
				backend: "typesafe",
				modelVersion: "triage-fixture",
				results,
				startedAtMs: Date.now(),
				deadlineMs: ctx.config.deadlineMs,
			});
		},
	};
	const legacy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			expect(String(url)).toEndWith("/v1/systemone");
			const request = JSON.parse(String(init?.body));
			expect(request.model).toBe("jev-latest");
			expect(request.questions.level.type).toBe("choice");
			return Response.json({
				model: "jev-1.13.0",
				answers: {
					level: {
						type: "choice",
						choice: "low",
						confidence: 1,
						probabilities: Object.fromEntries(
							Object.keys(request.questions.level.criteria).map(level => [level, level === "low" ? 1 : 0]),
						),
					},
				},
				usage: { input_tokens: 10, output_tokens: 1 },
			});
		}),
	);
	const deps = {
		settings,
		model,
		registry: {
			authStorage: {
				credentials: { list: () => [{ id: 1 }] },
				keys: { source: () => ({ kind: "api_key" }), resolver: () => "native-key" },
			},
			getAvailable: () => [getBundledModel("typesafe", "jev-latest")!],
			getApiKey: async () => "native-key",
			resolver: () => "native-key",
			resolveModelHeaders: async () => undefined,
		} as never,
		triage: {
			currentEffort: Effort.High,
			context: {
				lastUserTurn: "investigate a lost update",
				lastAssistantSummary: "The race is in persistence.",
				todoCounts: { open: 2, closed: 1 },
				activeToolNames: ["read", "edit"],
				previousTurnErrored: true,
			},
			entry: {
				generation: 1,
				sequence: 1,
				sessionId: "triage",
				agentKind: "main",
				isAdvisorSession: false,
				depth: 0,
				backend,
				sink: {
					appendCustomEntry: (type: string, data: unknown) => {
						logs.push({ type, data });
						logged.resolve();
						return "log";
					},
				},
			},
			onHint: (hint: string) => hints.push(hint),
		},
	} as ClassifyDifficultyDeps;
	return { deps, requests, logs, hints, legacy, logged: logged.promise };
}

test("uses a delegated solution-space description as the triage request", async () => {
	const f = fixture();
	const result = await classifyDifficulty(
		{ request: "implement the whole assignment", solutionSpace: "bounded change, no unknowns" },
		f.deps,
	);
	expect(result).toBe(Effort.High);
	const payload = f.requests[0]?.state.payload;
	expect(payload).toMatchObject({ request: "bounded change, no unknowns" });
});

test("supported sparse ladder and configured max ceiling constrain automatic effort", async () => {
	const f = fixture();
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.High);
	expect(f.legacy).not.toHaveBeenCalled();
	const depth = f.requests[0].questions.find(q => q.id === "reasoning_depth_needed")!;
	expect(depth.kind === "choice" && depth.candidates.map(c => c.label)).toEqual(["low", "high", "max"]);
});

test("max is selectable only with opt-in", async () => {
	const f = fixture({ max: "max" });
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Max);
});

for (const option of [{ kind: "ambiguous" }, { clarify: 0.9 }]) {
	test(`ambiguity keeps current effort and suggests clarification ${JSON.stringify(option)}`, async () => {
		const f = fixture({ ...option, effort: "low" });
		expect(await classifyDifficulty("change it", f.deps)).toBe(Effort.High);
		expect(f.hints).toEqual(["The request may be ambiguous; consider asking a clarifying question before acting."]);
	});
}

test("invalid unsupported answer and abstention retain legacy resolution", async () => {
	for (const option of [{ effort: "medium" }, { abstain: true }]) {
		const f = fixture(option);
		expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Low);
		expect(f.hints).toEqual([]);
	}
});

test("suggest leaves effort to legacy and exposes a nonbinding hint", async () => {
	const f = fixture({ mode: "suggest" });
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Low);
	expect(f.hints).toEqual(["Consider high reasoning effort for this turn; this is a non-binding suggestion."]);
});

test("shadow logs legacy agreement without changing effort or emitting a hint", async () => {
	const f = fixture({ mode: "shadow", effort: "low" });
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Low);
	expect(f.requests).toHaveLength(0);
	await f.logged;
	expect(f.requests).toHaveLength(1);
	const record = f.logs.find(log => log.type === "decision")?.data as DecisionLogRecord;
	expect(record.mode).toBe("shadow");
	expect(record.applied).toEqual([]);
	expect(record.evidence).toContain("legacy-effort:low");
	expect(record.evidence).toContain("legacy-agreement:true");
	expect(f.hints).toEqual([]);
});

test("a stalled decision hits its inner deadline and falls back to legacy", async () => {
	const f = fixture();
	cfgDecisionTurnTriageDeadlineMs.set(f.deps.settings, 20);
	f.deps.triage!.entry.backend!.evaluate = () => Promise.withResolvers<never>().promise;
	// Exercise the real entry deadline (including a backend ignoring abort).
	const started = performance.now();
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Low);
	expect(performance.now() - started).toBeLessThan(1000);
	expect(f.legacy).toHaveBeenCalledTimes(1);
	expect(f.hints).toEqual([]);
});

test("off ignores even a configured injected backend and emits no decision journal", async () => {
	const f = fixture();
	cfgDecisionTurnTriageMode.set(f.deps.settings, "off");
	expect(await classifyDifficulty("redesign the scheduler", f.deps)).toBe(Effort.Low);
	expect(f.requests).toEqual([]);
	expect(f.logs).toEqual([]);
});

test("compact context carries previous user and assistant evidence, not tool payloads", () => {
	const context = buildTurnTriageContext(
		[
			{ role: "user", content: "Find the lost update", timestamp: 1 },
			{ ...createAssistantMessage("Persistence owns this race.\nDetailed second line."), stopReason: "error" },
			{
				role: "toolResult",
				toolCallId: "tool",
				toolName: "read",
				content: [{ type: "text", text: "sensitive tool result" }],
				isError: true,
				timestamp: 2,
			},
		],
		[{ status: "in_progress" }, { status: "completed" }, { status: "abandoned" }],
		["read", "edit"],
	);
	expect(context).toEqual({
		lastUserTurn: "Find the lost update",
		lastAssistantSummary: "Persistence owns this race.",
		previousTurnErrored: true,
		todoCounts: { open: 1, closed: 2 },
		activeToolNames: ["read", "edit"],
	});
});

test("high clarification probability preserves effort even with uncertain turn kind", async () => {
	const f = fixture({ clarify: 0.9, effort: "low" });
	const backend = f.deps.triage!.entry.backend!;
	const evaluate = backend.evaluate;
	backend.evaluate = async (request, context) => {
		const result = await evaluate(request, context);
		const kind = result.results.turn_kind.answer;
		if (kind?.kind === "choice") kind.confidence = 0.1;
		return result;
	};
	expect(await classifyDifficulty("change it", f.deps)).toBe(Effort.High);
	expect(f.hints).toEqual(["The request may be ambiguous; consider asking a clarifying question before acting."]);
});

test("clarification in suggest mode preserves incumbent effort selection", async () => {
	const f = fixture({ mode: "suggest", kind: "ambiguous", clarify: 0.9 });
	expect(await classifyDifficulty("change it", f.deps)).toBe(Effort.Low);
	expect(f.legacy).toHaveBeenCalledTimes(1);
	expect(f.hints).toEqual(["The request may be ambiguous; consider asking a clarifying question before acting."]);
});
