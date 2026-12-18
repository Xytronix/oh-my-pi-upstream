import { describe, expect, it } from "bun:test";
import { buildSkillCatalogueSnapshot, prepareSkillHint, selectSkills } from "../../src/decision/inputs/skills";
import type { DecisionEntryContext } from "../../src/decision";
import type { DecisionBackend, DecisionCapabilities, DecisionRequest } from "../../src/decision/types";
import type { Skill } from "../../src/extensibility/skills";
import { fakeBackend, testResult, testSettings } from "./fixtures";

function skill(name: string, description: string): Skill {
	return { name, description, filePath: import.meta.path, baseDir: import.meta.dir, source: "test" };
}

/** Gates pass, every relevance abstains low: the broad request is all these tests inspect. */
function recording(limits: Partial<DecisionCapabilities>, error = false) {
	const requests: DecisionRequest[] = [];
	const base = fakeBackend();
	const backend: DecisionBackend = {
		...base,
		capabilities: { ...base.capabilities, ...limits },
		evaluate: async req => {
			requests.push(req);
			if (error) return testResult({}, { error: { kind: "auth", httpStatus: 401, retryable: false } });
			const results = Object.fromEntries(
				req.questions.map(question => [
					question.id,
					{
						questionId: question.id,
						version: question.version,
						abstained: false,
						answer: {
							kind: "noul" as const,
							noul: question.id.startsWith("relevance:") ? 0 : 0.9,
							confidenceKind: "none" as const,
						},
					},
				]),
			);
			return testResult(results, {
				provenance: {
					backend: "typesafe",
					modelVersion: "jev-1.12",
					policyVersion: req.policyVersion,
					snapshotId: req.state.snapshotId,
					workspaceId: req.state.workspaceId,
					permissionScopeId: req.state.permissionScopeId,
					cacheHit: false,
					attempts: 1,
				},
			});
		},
	};
	return { backend, requests };
}

function entry(backend: DecisionBackend, overrides: Record<string, unknown> = {}): DecisionEntryContext {
	return {
		settings: testSettings({
			"decision.backend": "typesafe",
			"decision.skills.mode": "suggest",
			"decision.skills.deadlineMs": 2000,
			...overrides,
		}),
		sessionId: "skills-breadth",
		generation: 0,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
	};
}

const judged = (request: DecisionRequest) =>
	request.questions.filter(question => question.id.startsWith("relevance:")).map(question => question.id.slice(10));

const UNCAPPED = { maxStateTokens: 262_144, maxQuestionsPerRequest: 1024 };

describe("skill selection breadth", () => {
	it("judges the whole catalogue, lexical matches first, when it fits one request", async () => {
		const { backend, requests } = recording(UNCAPPED);
		const skills = [
			skill("color-grading", "Image color grading workflow"),
			skill("postgres-failover", "Postgres replication failover runbook"),
			skill("k8s-rollout", "Kubernetes deployment rollout checks"),
		];
		await selectSkills(buildSkillCatalogueSnapshot(skills), "Fix the postgres failover", entry(backend));
		expect(judged(requests[0])).toEqual(["postgres-failover", "color-grading", "k8s-rollout"]);
	});

	it("prefilters lexically to the judge's question cap when the catalogue exceeds it", async () => {
		const { backend, requests } = recording({ maxStateTokens: 65_536, maxQuestionsPerRequest: 12 });
		const skills = [
			...Array.from({ length: 20 }, (_, i) => skill(`pg-${i}`, `Postgres failover runbook ${i}`)),
			...Array.from({ length: 80 }, (_, i) => skill(`other-${i}`, `Unrelated topic ${i}`)),
		];
		await selectSkills(buildSkillCatalogueSnapshot(skills), "Fix the postgres failover", entry(backend));
		const ids = judged(requests[0]);
		// The two gates plus ten candidates fill the 12-question request.
		expect(ids).toHaveLength(10);
		expect(ids.every(id => id.startsWith("pg-"))).toBe(true);
	});

	it("caps a large judge's roster to what the skill deadline can answer", async () => {
		const { backend, requests } = recording(UNCAPPED);
		const skills = Array.from({ length: 300 }, (_, i) => skill(`pg-${i}`, `Postgres failover runbook ${i}`));
		await selectSkills(buildSkillCatalogueSnapshot(skills), "Fix the postgres failover", entry(backend));
		// 64 candidates per 5 s of deadline: the 2 s deadline takes 25.
		expect(judged(requests[0])).toHaveLength(25);
	});

	it("trims the roster to the state byte budget instead of abstaining", async () => {
		const { backend, requests } = recording(UNCAPPED);
		const skills = [
			...Array.from({ length: 20 }, (_, i) =>
				skill(`pg-${i}`, `Postgres failover runbook ${i} covering replication lag, promotion and fencing`),
			),
			...Array.from({ length: 80 }, (_, i) => skill(`other-${i}`, `Unrelated topic ${i}`)),
		];
		const ctx = entry(backend, { "decision.skills.maxStateBytes": 1500 });
		await selectSkills(buildSkillCatalogueSnapshot(skills), "Fix the postgres failover", ctx);
		expect(requests).toHaveLength(1);
		expect(requests[0].state.bytes).toBeLessThanOrEqual(1500);
		const ids = judged(requests[0]);
		expect(ids.length).toBeGreaterThan(0);
		expect(ids.every(id => id.startsWith("pg-"))).toBe(true);
	});

	it("keeps the unavailable-judge shortlist lexical when the whole catalogue was judged", async () => {
		const { backend, requests } = recording(UNCAPPED, true);
		const skills = [
			skill("postgres-failover", "Postgres replication failover runbook"),
			...Array.from({ length: 9 }, (_, i) => skill(`other-${i}`, `Unrelated topic ${i}`)),
		];
		const hint = await prepareSkillHint(skills, "Fix the postgres failover", entry(backend), true);
		expect(judged(requests[0])).toHaveLength(10);
		expect(hint?.content).toContain("Skill judge unavailable");
		expect(skills.filter(item => hint?.content.includes(`- ${item.name}:`)).map(item => item.name)).toEqual([
			"postgres-failover",
		]);
	});
});

describe("skill selection caching", () => {
	it("answers an identical later turn from the decision cache", async () => {
		const { backend, requests } = recording(UNCAPPED);
		const snapshot = buildSkillCatalogueSnapshot([
			skill("postgres-failover", "Postgres replication failover runbook"),
		]);
		const first = entry(backend);
		await selectSkills(snapshot, "Fix the postgres failover", first);
		await selectSkills(snapshot, "Fix the postgres failover", { ...first, generation: 1, sequence: 2 });
		expect(requests).toHaveLength(1);
	});
});
