import { afterEach, describe, expect, it, vi } from "bun:test";
import { Settings } from "../../src/config/settings";
import { resolveEffectiveAgentModelSelection } from "../../src/config/model-resolver";
import { routeSubagent, type SubagentRoutingInput } from "../../src/decision/routing/subagent";
import type { DecisionBackend, DecisionCallContext, DecisionRequest, DecisionResult } from "../../src/decision/types";
import { cfgDecisionBackend, cfgDecisionSubagentRoutingMode } from "@oh-my-pi/pi-coding-agent/decision/settings";

function settings(
	mode: "off" | "shadow" | "suggest" | "automatic" = "automatic",
	profiles: Record<string, string> = {
		mechanical_edit: "@smol",
		investigation: "@task",
		cross_file_refactor: "@task",
		review: "@slow",
		vision: "@vision",
	},
) {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.subagentRouting.mode": mode,
		"decision.subagentRouting.log": "off",
		"task.routingProfiles": profiles,
		modelRoles: { default: "p/default", smol: "p/smol", task: "p/task", slow: "p/slow", vision: "p/vision" },
	});
}

function backend(profile = "mechanical_edit"): DecisionBackend {
	return {
		id: "typesafe",
		modelVersion: "jev-1.12",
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
		evaluate: async (req: DecisionRequest, _ctx: DecisionCallContext): Promise<DecisionResult> => ({
			contractVersion: 1,
			results: Object.fromEntries(
				req.questions.map(q => [
					q.id,
					q.kind === "choice"
						? {
								questionId: q.id,
								version: q.version,
								abstained: false,
								answer: {
									kind: "choice",
									candidateId: profile,
									probabilities: Object.fromEntries(
										q.candidates.map(c => [
											c.label,
											c.id === profile ? 0.9 : 0.1 / Math.max(1, q.candidates.length - 1),
										]),
									),
									confidence: 0.9,
									confidenceKind: "distribution",
								},
							}
						: q.kind === "score"
							? {
									questionId: q.id,
									version: q.version,
									abstained: false,
									answer: {
										kind: "score",
										score: 0,
										levelCount: q.levels.length,
										confidenceKind: "distribution",
										confidence: 0.9,
										probabilities: { "0": 1, "1": 0, "2": 0 },
									},
								}
							: {
									questionId: q.id,
									version: q.version,
									abstained: false,
									answer: { kind: "noul", noul: 0, confidenceKind: "none" },
								},
				]),
			),
			timing: { startedAtMs: Date.now(), durationMs: 1, deadlineMs: 500, timedOut: false },
			provenance: {
				backend: "typesafe",
				modelVersion: "jev-1.12",
				policyVersion: 1,
				snapshotId: "",
				workspaceId: "",
				permissionScopeId: "",
				cacheHit: false,
				attempts: 1,
			},
		}),
	};
}

function input(overrides: Partial<SubagentRoutingInput> = {}): SubagentRoutingInput {
	return {
		assignment: "Rename the named field in one file",
		agentName: "task",
		structured: false,
		imageCount: 0,
		isolated: false,
		parentModel: "p/default",
		selectionTier: "inherit-parent",
		requiresTools: false,
		...overrides,
	};
}

async function route(
	overrides: Partial<SubagentRoutingInput> = {},
	mode: "off" | "shadow" | "suggest" | "automatic" = "automatic",
	profiles?: Record<string, string>,
) {
	const s = settings(mode, profiles);
	return routeSubagent(input(overrides), {
		settings: s,
		sessionId: "s",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend: backend(),
	});
}

describe("subagent routing invariants", () => {
	it("explicit model wins", () =>
		expect(
			resolveEffectiveAgentModelSelection({
				requestModel: "p/explicit",
				routedModel: "@smol",
				settings: settings(),
				activeModelPattern: "p/default",
			}),
		).toMatchObject({ tier: "request-explicit", patterns: ["p/explicit"] }));
	it("ordered arrays are preserved", () =>
		expect(
			resolveEffectiveAgentModelSelection({
				requestModel: ["p/a", "p/b"],
				routedModel: "@smol",
				settings: settings(),
			}).patterns,
		).toEqual(["p/a", "p/b"]));
	it("@default-first stays inherited request", () =>
		expect(
			resolveEffectiveAgentModelSelection({
				requestModel: ["@default", "p/b"],
				routedModel: "@smol",
				settings: settings(),
				activeModelPattern: "p/parent",
			}),
		).toMatchObject({ tier: "request-default-inherit", patterns: ["p/parent", "p/b"] }));
	it("agent override wins routing", () =>
		expect(
			resolveEffectiveAgentModelSelection({
				settingsOverride: "p/override",
				routedModel: "@smol",
				settings: settings(),
			}).tier,
		).toBe("agent-override"));
	it("frontmatter wins routing", () =>
		expect(
			resolveEffectiveAgentModelSelection({ agentModel: "p/front", routedModel: "@smol", settings: settings() })
				.tier,
		).toBe("agent-frontmatter"));
	it("off is behaviorally inert", async () => expect(await route({}, "off")).toMatchObject({ profile: undefined }));
	it("shadow never applies", async () =>
		expect(await route({}, "shadow")).toMatchObject({ profile: undefined, reason: "shadow" }));
	it("suggest returns metadata only", async () =>
		expect(await route({}, "suggest")).toMatchObject({ profile: "mechanical_edit", tier: "suggest" }));
	it("automatic classifies inherited requests", async () =>
		expect(await route()).toMatchObject({ profile: "mechanical_edit", tier: "automatic" }));
	it("automatic still classifies model-generated explicit tiers", async () =>
		expect(await route({ selectionTier: "request-explicit" })).toMatchObject({ profile: "mechanical_edit" }));
	it("image requirements prefilter to vision", async () =>
		expect(await route({ imageCount: 1 }, "automatic")).toMatchObject({ profile: undefined }));
	it("empty routingProfiles is inert", async () =>
		expect(await route({}, "automatic", {})).toMatchObject({ profile: undefined, reason: "catalogue-empty" }));
	it("keeps category semantics when the configured role is unresolved", async () =>
		expect(await route({}, "automatic", { mechanical_edit: "@missing", investigation: "@task" })).toMatchObject({
			profile: "mechanical_edit",
			selector: "@missing",
		}));

	it("routed selector occupies only the new lowest precedence slot", () =>
		expect(
			resolveEffectiveAgentModelSelection({
				routedModel: "@smol",
				settings: settings(),
				activeModelPattern: "p/default",
			}),
		).toMatchObject({ tier: "routed", source: "@smol", patterns: ["p/smol"] }));
	it("omitting routedModel preserves inherited resolver contract", () =>
		expect(
			resolveEffectiveAgentModelSelection({ settings: settings(), activeModelPattern: "p/default" }),
		).toMatchObject({ tier: "inherit-parent", patterns: ["p/default"] }));
	it("routes categorical completion answers without requiring fabricated confidence", async () => {
		const s = settings();
		cfgDecisionBackend.override(s, "completion");
		const source = backend("investigation");
		const completion: DecisionBackend = {
			...source,
			id: "completion",
			capabilities: { ...source.capabilities, confidenceKind: "self-report" },
			status: () => ({ ...source.status(), id: "completion" }),
			evaluate: async (request, context) => {
				const result = await source.evaluate(request, context);
				result.provenance.backend = "completion";
				for (const row of Object.values(result.results)) {
					if (!row.answer || (row.answer.kind !== "choice" && row.answer.kind !== "score")) continue;
					delete row.answer.confidence;
					delete row.answer.probabilities;
					row.answer.confidenceKind = "self-report";
				}
				return result;
			},
		};
		const result = await routeSubagent(input(), {
			settings: s,
			sessionId: "completion-routing",
			generation: 0,
			sequence: 0,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend: completion,
		});
		expect(result).toMatchObject({ profile: "investigation", tier: "automatic", selector: "@task" });
	});
});

describe("routing confidence boundaries", () => {
	async function routeChoice(confidence: number, probabilities?: Record<string, number>) {
		const s = settings("automatic", { mechanical_edit: "@smol", investigation: "@task" });
		const source = backend();
		const candidate: DecisionBackend = {
			...source,
			evaluate: async (request, context) => {
				const result = await source.evaluate(request, context);
				const row = result.results.worker_profile;
				if (row?.answer?.kind !== "choice") throw new Error("Missing worker choice fixture");
				row.answer.confidence = confidence;
				row.answer.probabilities = probabilities;
				return result;
			},
		};
		return routeSubagent(input(), {
			settings: s,
			sessionId: `confidence-${confidence}-${JSON.stringify(probabilities)}`,
			generation: 0,
			sequence: 0,
			agentKind: "main",
			isAdvisorSession: false,
			depth: 0,
			backend: candidate,
		});
	}

	it("keeps the inherited model below the shared confidence floor", async () => {
		const result = await routeChoice(0.56, { mechanical_edit: 0.8, investigation: 0.2 });
		expect(result).toMatchObject({ profile: undefined, reason: "abstain_low_confidence" });
		expect(result.selector).toBeUndefined();
	});

	it("keeps the inherited model when the two leading profiles are too close", async () => {
		const result = await routeChoice(0.9, { mechanical_edit: 0.57, investigation: 0.43 });
		expect(result).toMatchObject({ profile: undefined, reason: "margin_too_small" });
		expect(result.selector).toBeUndefined();
	});

	it("does not auto-route without a distribution to check the margin", async () => {
		const result = await routeChoice(0.9);
		expect(result.profile).toBeUndefined();
		expect(result.selector).toBeUndefined();
	});

	it("routes an eligible profile at the shared confidence floor with adequate separation", async () => {
		const result = await routeChoice(0.6, { mechanical_edit: 0.8, investigation: 0.2 });
		expect(result).toMatchObject({ profile: "mechanical_edit", selector: "@smol", reason: "applied" });
	});
});

afterEach(() => vi.restoreAllMocks());
it("preserves global suggestion mode under a project escalation", async () => {
	const s = settings("suggest");
	cfgDecisionSubagentRoutingMode.set(s, "suggest");
	vi.spyOn(s, "getProjectSettings").mockReturnValue({ decision: { subagentRouting: { mode: "automatic" } } });
	cfgDecisionSubagentRoutingMode.override(s, "automatic");
	const result = await routeSubagent(input(), {
		settings: s,
		sessionId: "project-routing",
		generation: 0,
		sequence: 0,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend: backend(),
	});
	expect(result).toMatchObject({ profile: "mechanical_edit", tier: "suggest" });
	expect(result.selector).toBeUndefined();
});
