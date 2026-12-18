import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Type } from "@sinclair/typebox";
import {
	snapshotToolPreflight,
	prepareToolPreflight,
	finalizeToolPreflight,
	retrieveToolCandidates,
} from "../../src/decision/tool-preflight";
import { buildSkillTaskContext } from "../../src/decision/skill-task-context";
import type { DecisionAnswer, DecisionRequest, DecisionBackend } from "../../src/decision/types";
import { fakeBackend, testResult, testSettings } from "./fixtures";

function fixture(count = 3) {
	const tools = Array.from({ length: count }, (_, index): AgentTool => ({
		name: `metric_${index}`,
		label: "Metric",
		description: `CPU diagnostics chart ${index}`,
		parameters: Type.Object({ node: Type.String() }),
		execute: async () => {
			throw new Error("No execution");
		},
	}));
	const map = new Map(tools.map(tool => [tool.name, tool]));
	const source = {
		toolCommands: {
			tools: map,
			mountedNames: new Set(map.keys()),
			builtInNames: new Set<string>(),
			isActive: () => false,
		},
		enabledNames: ["read", "bash", ...map.keys()],
		getTool: (name: string) => map.get(name),
	};
	const snapshot = snapshotToolPreflight(source);
	const settings = testSettings({ "decision.backend": "typesafe", "decision.tools.mode": "automatic" });
	const requests: DecisionRequest[] = [];
	const makeBackend = (scores: number[], sufficient = 0.95, needsTools = 0.9): DecisionBackend => ({
		...fakeBackend(),
		modelVersion: "jev-1.13.0",
		evaluate: async request => {
			requests.push(request);
			const results = Object.fromEntries(
				request.questions.map((question, index) => {
					const answer: DecisionAnswer = {
						kind: "noul",
						noul:
							question.id === "needsTools"
								? needsTools
								: question.id === "sufficient"
									? sufficient
									: (scores[index] ?? 0),
						confidenceKind: "none",
					};
					return [question.id, { questionId: question.id, version: question.version, abstained: false, answer }];
				}),
			);
			return testResult(results, {
				provenance: {
					backend: "typesafe",
					modelVersion: "jev-1.13.0",
					policyVersion: request.policyVersion,
					snapshotId: request.state.snapshotId,
					workspaceId: request.state.workspaceId,
					permissionScopeId: request.state.permissionScopeId,
					cacheHit: false,
					attempts: 1,
				},
			});
		},
	});
	const entry = (backend: DecisionBackend) => ({
		settings,
		sessionId: "tool-policy",
		generation: 0,
		sequence: 1,
		agentKind: "main" as const,
		isAdvisorSession: false,
		depth: 0,
		backend,
	});
	return { snapshot, settings, requests, makeBackend, entry, tools };
}
describe("bounded semantic tool selection", () => {
	it("preloads multiple independently relevant tools, not a single winner or low-fit neighbor", async () => {
		const f = fixture();
		const p = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU diagnostics",
			f.entry(f.makeBackend([0.96, 0.9, 0.1])),
			() => true,
		);
		expect(p.selected).toEqual(["metric_0", "metric_1"]);
		expect(p.contracts).toHaveLength(2);
		expect(f.requests).toHaveLength(1);
	});
	it("keeps discovery available when the shortlist lacks necessary capabilities", async () => {
		const f = fixture();
		const p = await prepareToolPreflight(
			f.snapshot,
			"Inspect CPU diagnostics",
			f.entry(f.makeBackend([0.99, 0.9, 0.1], 0.2)),
			() => true,
		);
		expect(p.contracts).toEqual([]);
		expect(p.reason).toBe("policy_gate");
	});
	it("pins exact requested tools even when semantic ranking abstains", async () => {
		const f = fixture();
		const p = await prepareToolPreflight(
			f.snapshot,
			"Use `metric_2` and inspect CPU",
			f.entry(f.makeBackend([0, 0, 0], 0)),
			() => true,
		);
		expect(p.selected).toEqual(["metric_2"]);
		expect(p.contracts).toHaveLength(1);
	});
	it("pins only backticked names, never bare words", async () => {
		const f = fixture();
		const backtick = await prepareToolPreflight(
			f.snapshot,
			"Run `metric_1` for the node",
			f.entry(f.makeBackend([0, 0, 0], 0)),
			() => true,
		);
		expect(backtick.selected).toEqual(["metric_1"]);
		const bare = await prepareToolPreflight(
			f.snapshot,
			"Explain what metric_1 measures",
			f.entry(f.makeBackend([0, 0, 0], 0)),
			() => true,
		);
		expect(bare.selected).toEqual([]);
		const deterministic = testSettings({ "decision.backend": "deterministic", "decision.tools.mode": "automatic" });
		const exact = await prepareToolPreflight(
			f.snapshot,
			"Compare metric_0 with `metric_2`.",
			{ ...f.entry(f.makeBackend([])), settings: deterministic },
			() => true,
		);
		expect(exact.selected).toEqual(["metric_2"]);
		expect(exact.reason).toBe("explicit");
	});
	it("selects nothing but pinned tools when the task needs no tool docs", async () => {
		const f = fixture();
		const gated = await prepareToolPreflight(
			f.snapshot,
			"Explain what CPU diagnostics mean",
			f.entry(f.makeBackend([0.99, 0.99, 0.99], 0.95, 0.2)),
			() => true,
		);
		expect(f.requests[0]?.questions.map(question => question.id)).toContain("needsTools");
		expect(gated.selected).toEqual([]);
		expect(gated.contracts).toEqual([]);
		expect(gated.reason).toBe("not_needed");
		const pinned = await prepareToolPreflight(
			f.snapshot,
			"Explain `metric_0` and the CPU diagnostics",
			f.entry(f.makeBackend([0.99, 0.99, 0.99], 0.95, 0.2)),
			() => true,
		);
		expect(pinned.selected).toEqual(["metric_0"]);
		expect(pinned.reason).toBe("not_needed");
	});
	it("bounds metadata candidates before invoking the classifier", () => {
		const f = fixture(200);
		expect(retrieveToolCandidates(f.snapshot, "Inspect CPU diagnostics")).toHaveLength(64);
	});
	it("names each candidate in its own relevance question, not only by its list position", async () => {
		const f = fixture();
		await prepareToolPreflight(f.snapshot, "Inspect CPU diagnostics", f.entry(f.makeBackend([])), () => true);
		const names = f.tools.map(tool => tool.name);
		const named = f.requests[0].questions
			.filter(question => question.id.startsWith("candidate"))
			.map(question => names.filter(name => JSON.stringify(question.instructions).includes(name)));
		expect(named.map(match => match.length)).toEqual([1, 1, 1]);
		expect(new Set(named.flat()).size).toBe(3);
	});
	it("uses bounded prior context for a follow-up, not an unrelated standalone request", async () => {
		const f = fixture();
		const history = {
			messages: [
				{
					role: "user" as const,
					content: [{ type: "text" as const, text: "Inspect CPU diagnostics" }],
					timestamp: 1,
				},
			],
		};
		const context = buildSkillTaskContext("continue with that", history);
		const p = await prepareToolPreflight(
			f.snapshot,
			"continue with that",
			f.entry(f.makeBackend([0.9, 0, 0])),
			() => true,
			context,
		);
		expect(p.selected).toEqual(["metric_0"]);
		expect(f.requests[0].state.payload).toMatchObject({
			query: "continue with that",
			taskContext: { purpose: "reference-resolution-only" },
		});
		expect(buildSkillTaskContext("Write a poem", history)).toBeUndefined();
	});
	it("rejects late ranking results without loading stale contracts", async () => {
		const f = fixture();
		let current = true;
		const original = f.makeBackend([1, 1, 1]);
		const backend: DecisionBackend = {
			...original,
			evaluate: async (request, ctx) => {
				current = false;
				return original.evaluate(request, ctx);
			},
		};
		const p = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry(backend), () => current);
		expect(p.contracts).toEqual([]);
	});
	it("never exceeds the remaining shared skill/tool context budget", async () => {
		const f = fixture();
		const p = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry(f.makeBackend([1, 1, 1])), () => true);
		const result = finalizeToolPreflight(p, [], 800);
		expect(result.trace.bytes).toBeLessThanOrEqual(800);
		expect(result.trace.omitted.length).toBeGreaterThan(0);
		expect(
			result.messages.reduce((n, m) => n + (typeof m.content === "string" ? Buffer.byteLength(m.content) : 0), 0),
		).toBe(result.trace.bytes);
	});
	it("returns unchanged fallback on a classifier error", async () => {
		const f = fixture();
		const backend = {
			...fakeBackend(),
			evaluate: async () => {
				throw new Error("Unavailable");
			},
		};
		const p = await prepareToolPreflight(f.snapshot, "Inspect CPU", f.entry(backend), () => true);
		expect(p.contracts).toEqual([]);
	});
});
