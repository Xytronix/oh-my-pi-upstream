import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import type { ModelRegistry } from "../../src/config/model-registry";
import type { DecisionEntryContext } from "../../src/decision";
import { buildSkillCatalogueSnapshot, selectSkills } from "../../src/decision/inputs/skills";
import { type EvidenceItem, rerankEvidence } from "../../src/decision/rerank";
import { cfgDecisionSkillsRanker } from "../../src/decision/settings";
import type { DecisionBackend, DecisionRequest } from "../../src/decision/types";
import type { Skill } from "../../src/extensibility/skills";
import { fakeBackend, testResult, testSettings } from "./fixtures";

const rerankModel = {
	id: "rerank-2.5",
	name: "Rerank 2.5",
	provider: "voyage-test",
	api: "openrouter-rerank",
	baseUrl: "https://rerank.invalid/v1",
	kind: "rerank",
	reasoning: false,
	input: ["text"],
	cost: { input: 0.05, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 32000,
	maxTokens: 0,
} as Model<Api>;
// Only credentials and the model pool are faked; role resolution and the HTTP client stay real.
const registry = {
	getAvailable: () => [rerankModel],
	getApiKey: async () => "test-key",
	authStorage: { credentials: { list: () => [] } },
} as unknown as ModelRegistry;

/** Answers `/rerank` with `score(document)` per document; records the documents sent. */
function rerankEndpoint(score: (document: string) => number | undefined, status = 200) {
	const sent: string[][] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation((async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { documents: string[] };
		sent.push(body.documents);
		if (status !== 200) return Response.json({ error: { message: "upstream down" } }, { status });
		const results = body.documents.flatMap((document, index) => {
			const relevance = score(document);
			return relevance === undefined ? [] : [{ index, relevance_score: relevance }];
		});
		return Response.json({ results, usage: { total_tokens: 10 } });
	}) as typeof fetch);
	return sent;
}

/** A judge answering every fit question yes and every broad relevance question no. */
function recordingJudge() {
	const requests: DecisionRequest[] = [];
	const base = fakeBackend();
	const backend: DecisionBackend = {
		...base,
		evaluate: async req => {
			requests.push(req);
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
					modelVersion: "jev-test",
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

function entry(
	backend: DecisionBackend,
	overrides: Record<string, unknown> = {},
	ranker: "judge" | "rerank" = "rerank",
): DecisionEntryContext {
	const settings = testSettings({
		"decision.backend": "typesafe",
		"decision.skills.mode": "suggest",
		"decision.skills.deadlineMs": 2000,
		"decision.rerank.mode": "automatic",
		modelRoles: { rerank: "voyage-test/rerank-2.5" },
		...overrides,
	});
	// Trusted-global: the global layer, not a runtime override.
	cfgDecisionSkillsRanker.set(settings, ranker);
	return {
		settings,
		sessionId: "rerank-role",
		generation: 0,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		modelRegistry: registry,
		backend,
	};
}

function skill(name: string, description: string): Skill {
	return { name, description, filePath: import.meta.path, baseDir: import.meta.dir, source: "test" };
}
const SKILLS = buildSkillCatalogueSnapshot([
	skill("postgres-failover", "Promote a Postgres replica during failover"),
	skill("color-grading", "Grade footage colors"),
	skill("k8s-rollout", "Kubernetes deployment rollout checks"),
]);
const SCORES: Record<string, number> = { "k8s-rollout": 0.9, "postgres-failover": 0.6, "color-grading": 0.1 };
const scoreOf = (document: string) => SCORES[document.slice(0, document.indexOf(":"))];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("rerank model role", () => {
	it("replaces the broad judge stage and sends only the reranked top candidates to fit", async () => {
		rerankEndpoint(scoreOf);
		const { backend, requests } = recordingJudge();
		const selection = await selectSkills(SKILLS, "Roll out the new deployment", entry(backend));
		expect(requests.map(request => request.questions.map(question => question.id))).toEqual([
			["fit:k8s-rollout", "fit:postgres-failover"],
		]);
		expect(selection.ids).toEqual(["k8s-rollout", "postgres-failover"]);
	});

	it.each([
		["an HTTP failure", 500, scoreOf],
		["an incomplete ranking", 200, (document: string) => (document.startsWith("color") ? undefined : 0.5)],
	])("falls back to the broad judge on %s", async (_label, status, score) => {
		rerankEndpoint(score, status);
		const { backend, requests } = recordingJudge();
		await selectSkills(SKILLS, "Roll out the new deployment", entry(backend));
		expect(requests[0]?.questions.some(question => question.id.startsWith("relevance:"))).toBe(true);
	});

	it("never calls a reranker while the role is unset", async () => {
		const sent = rerankEndpoint(scoreOf);
		const { backend, requests } = recordingJudge();
		await selectSkills(SKILLS, "Roll out the new deployment", entry(backend, { modelRoles: {} }));
		expect(sent).toEqual([]);
		expect(requests[0]?.questions.some(question => question.id.startsWith("relevance:"))).toBe(true);
	});

	it("keeps the broad judge for skills unless the rerank ranker is chosen", async () => {
		const sent = rerankEndpoint(scoreOf);
		const { backend, requests } = recordingJudge();
		await selectSkills(SKILLS, "Roll out the new deployment", entry(backend, {}, "judge"));
		expect(sent).toEqual([]);
		expect(requests[0]?.questions.some(question => question.id.startsWith("relevance:"))).toBe(true);
	});

	it("orders retrieved evidence by rerank relevance without consulting the judge", async () => {
		rerankEndpoint(document => (document === "answer" ? 0.8 : 0.2));
		const { backend, requests } = recordingJudge();
		const items: EvidenceItem[] = [
			{ id: "web:a", sourceKind: "web", sourceId: "https://a", text: "old" },
			{ id: "web:b", sourceKind: "web", sourceId: "https://b", text: "answer" },
		];
		const ranked = await rerankEvidence(items, "the answer", entry(backend));
		expect(ranked.map(item => item.id)).toEqual(["web:b", "web:a"]);
		expect(requests).toEqual([]);
	});
});
