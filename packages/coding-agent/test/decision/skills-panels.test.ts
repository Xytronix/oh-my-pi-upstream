import { describe, expect, it } from "bun:test";
import {
	buildSkillCatalogueSnapshot,
	evaluateSkillSuggestions,
	prepareSkillHint,
} from "../../src/decision/inputs/skills";
import { serializeDecisionQuestions } from "../../src/decision/backend-utils";
import type { DecisionAnswer, DecisionBackend, DecisionRequest, DecisionLogRecord } from "../../src/decision/types";
import type { DecisionEntryContext } from "../../src/decision";
import type { Skill } from "../../src/extensibility/skills";
import { fakeBackend, testResult, testSettings } from "./fixtures";
import {
	cfgDecisionBackend,
	cfgDecisionSkillsDeadlineMs,
	cfgDecisionSkillsMode,
} from "@oh-my-pi/pi-coding-agent/decision/settings";

function catalogue(count: number): Skill[] {
	return Array.from({ length: count }, (_, i) => ({
		name: `skill-${String(i).padStart(3, "0")}`,
		description: "System repair operational workflow",
		filePath: import.meta.path,
		baseDir: import.meta.dir,
		source: "test",
	}));
}
function entry(backend: DecisionBackend): DecisionEntryContext {
	return {
		settings: testSettings({
			"decision.backend": "typesafe",
			"decision.skills.mode": "suggest",
			"decision.skills.deadlineMs": 2000,
		}),
		sessionId: "skills",
		generation: 0,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
	};
}
function scripted(fits: Record<string, number>, none = false) {
	const requests: DecisionRequest[] = [];
	const backend: DecisionBackend = {
		...fakeBackend(),
		evaluate: async req => {
			requests.push(req);
			const results = Object.fromEntries(
				req.questions.map(question => {
					let answer: DecisionAnswer;
					if (question.kind === "choice") {
						const real = question.candidates.filter(candidate => candidate.id !== "decision:none");
						const probabilities = Object.fromEntries(question.candidates.map(candidate => [candidate.label, 0]));
						if (none) probabilities["decision:none"] = 1;
						else
							real.slice(0, 3).forEach((candidate, index, top) => {
								probabilities[candidate.label] =
									top.length === 1 ? 1 : index === 0 ? 0.6 : 0.4 / (top.length - 1);
							});
						answer = {
							kind: "choice",
							candidateId: none ? "decision:none" : real[0].id,
							probabilities,
							confidence: 0.9,
							confidenceKind: "distribution",
						};
					} else {
						const prefix = question.id.startsWith("fit:")
							? "fit:"
							: question.id.startsWith("relevance:")
								? "relevance:"
								: undefined;
						const score = prefix ? (none ? 0 : (fits[question.id.slice(prefix.length)] ?? 0)) : 0.9;
						answer = {
							kind: "noul",
							noul: score,
							confidenceKind: "none",
						};
					}
					return [question.id, { questionId: question.id, version: question.version, abstained: false, answer }];
				}),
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
describe("skill selection", () => {
	it("excludes the selected candidate unless its own fit passes", async () => {
		const { backend } = scripted({ "skill-000": 0.1, "skill-001": 0.95 });
		expect(
			await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(2)), "Repair the system", entry(backend)),
		).toEqual(["skill-001"]);
	});
	it("returns all independently passing candidates, not just the winner", async () => {
		const { backend } = scripted({ "skill-000": 0.8, "skill-001": 0.7, "skill-002": 0.69 });
		expect(
			await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(3)), "Repair the system", entry(backend)),
		).toEqual(["skill-000", "skill-001"]);
	});
	it("sends each candidate description once in both bounded stages", async () => {
		const { backend, requests } = scripted({ "skill-000": 0.9 });
		const skills = catalogue(1);
		skills[0].description = "Unique sparse-table maintenance procedure.";
		expect(
			await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(skills), "Repair the system", entry(backend)),
		).toEqual(["skill-000"]);
		const broad = requests[0];
		const wire = JSON.stringify({ state: broad.state.payload, questions: serializeDecisionQuestions(broad) });
		expect(wire.split(skills[0].description).length - 1).toBe(1);
		const fit = requests[1];
		const fitWire = JSON.stringify({ state: fit.state.payload, questions: serializeDecisionQuestions(fit) });
		expect(fitWire.split(skills[0].description).length - 1).toBe(1);
	});
	it("names each candidate in its own relevance question, not only by its list position", async () => {
		const { backend, requests } = scripted({});
		await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(24)), "Repair the system", entry(backend));
		const relevance = Object.entries(serializeDecisionQuestions(requests[0])).filter(([id]) =>
			id.startsWith("relevance:"),
		);
		const ids = relevance.map(([id]) => id.slice("relevance:".length));
		expect(ids).toHaveLength(24);
		for (const [index, [, question]] of relevance.entries()) {
			const instructions = JSON.stringify(question.instructions);
			expect(ids.filter(id => instructions.includes(id))).toEqual([ids[index]]);
		}
	});
	it("rejects every candidate when a global applicability gate fails", async () => {
		const { backend } = scripted({ "skill-000": 0.95 });
		const evaluate = backend.evaluate;
		backend.evaluate = async (request, context) => {
			const result = await evaluate(request, context);
			for (const id of ["acts_on_system", "procedure_useful"]) {
				const answer = result.results[id]?.answer;
				if (answer?.kind === "noul") answer.noul = 0.1;
			}
			return result;
		};
		expect(
			await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(1)), "Repair the system", entry(backend)),
		).toEqual([]);
	});
	it("lets an unanswered candidate abstain without vetoing other candidates", async () => {
		const { backend } = scripted({ "skill-000": 0.95, "skill-001": 0.95 });
		const evaluate = backend.evaluate;
		backend.evaluate = async (request, context) => {
			const result = await evaluate(request, context);
			delete result.results["relevance:skill-001"];
			return result;
		};
		expect(
			await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(2)), "Repair the system", entry(backend)),
		).toEqual(["skill-000"]);
	});
	it("keeps explicit hidden skill requests even when the backend chooses none", async () => {
		const skills = catalogue(3);
		skills[1].hide = true;
		const { backend } = scripted({}, true);
		expect(
			await evaluateSkillSuggestions(
				buildSkillCatalogueSnapshot(skills),
				"Read skill://skill-001 and /skill:skill-002",
				entry(backend),
			),
		).toEqual(["skill-001", "skill-002"]);
	});
	it("preserves explicit namespaced hidden skills and their dependencies without scoring", async () => {
		const skills = catalogue(3);
		skills[0].name = "plugin";
		skills[0].hide = true;
		skills[1].name = "plugin:name";
		skills[1].hide = true;
		skills[1].requiresSkills = ["skill-002"];
		const { backend } = scripted({}, true);
		for (const request of ["Read skill://plugin:name", "Read /skill:plugin:name"]) {
			expect(await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(skills), request, entry(backend))).toEqual([
				"plugin:name",
				"skill-002",
			]);
		}
	});
	it("bypasses the backend entirely when every candidate is explicitly requested", async () => {
		const { backend, requests } = scripted({}, true);
		expect(
			await evaluateSkillSuggestions(
				buildSkillCatalogueSnapshot(catalogue(1)),
				"Read skill://skill-000",
				entry(backend),
			),
		).toEqual(["skill-000"]);
		expect(requests).toEqual([]);
	});
	it("keeps progressive abstention discoverable without re-disclosing the catalogue", async () => {
		const { backend } = scripted({}, true);
		const skills = catalogue(365);
		const hint = await prepareSkillHint(skills, "Repair the system", entry(backend), true);
		expect(hint?.content).toContain("skill://?q=<query>");
		expect(
			skills.some(skill => hint?.content.includes(skill.name) || hint?.content.includes(skill.description)),
		).toBe(false);
	});
	it("keeps progressive timeout bounded to a short unverified shortlist", async () => {
		const ctx = entry({ ...fakeBackend(), evaluate: () => Promise.withResolvers<never>().promise });
		cfgDecisionSkillsDeadlineMs.override(ctx.settings, 10);
		const skills = catalogue(365);
		const hint = await prepareSkillHint(skills, "Repair the system", ctx, true);
		expect(hint?.content).toContain("skill://?q=<query>");
		expect(hint?.details).toBeUndefined();
		expect(skills.filter(skill => hint?.content.includes(skill.name)).length).toBeLessThanOrEqual(5);
	});
	it("offers a bounded unverified lexical shortlist when the judge is unavailable", async () => {
		const ctx = entry({
			...fakeBackend(),
			evaluate: async () => testResult({}, { error: { kind: "auth", httpStatus: 401, retryable: false } }),
		});
		const skills = catalogue(40).map((skill, index) => ({
			...skill,
			description: index < 7 ? `Postgres replication failover runbook ${index}` : `Unrelated topic ${index}`,
		}));
		const hint = await prepareSkillHint(skills, "Fix the postgres replication failover", ctx, true);
		expect(hint?.content).toContain("Skill judge unavailable");
		expect(hint?.details).toBeUndefined();
		const listed = skills.filter(skill => hint?.content.includes(`- ${skill.name}:`));
		expect(listed.length).toBe(5);
		expect(listed.every(skill => skill.description.startsWith("Postgres"))).toBe(true);
		// The roster variant already lists every skill, so nothing is added there.
		expect(await prepareSkillHint(skills, "Fix the postgres replication failover", ctx, false)).toBeUndefined();
	});
	it("does not offer the shortlist when the judge answered that nothing fits", async () => {
		const { backend } = scripted({}, true);
		const skills = catalogue(10).map((skill, index) => ({ ...skill, description: `Postgres failover ${index}` }));
		const hint = await prepareSkillHint(skills, "Fix the postgres failover", entry(backend), true);
		expect(hint?.content).not.toContain("Skill judge unavailable");
		expect(hint?.content).toContain("skill://?q=<query>");
	});
	it("deterministic does not treat description overlap as a semantic match", async () => {
		const ctx = entry(fakeBackend());
		delete ctx.backend;
		cfgDecisionBackend.override(ctx.settings, "deterministic");
		const snapshot = buildSkillCatalogueSnapshot(catalogue(1));
		expect(await evaluateSkillSuggestions(snapshot, "Operational workflow", ctx)).toEqual([]);
		expect(await evaluateSkillSuggestions(snapshot, "Please use skill 000", ctx)).toEqual(["skill-000"]);
	});
	it("runs both shadow stages detached, records proposals and never returns a hint", async () => {
		const { backend } = scripted({ "skill-000": 0.9 });
		const ctx = entry(backend);
		cfgDecisionSkillsMode.override(ctx.settings, "shadow");
		const logged = Promise.withResolvers<DecisionLogRecord>();
		ctx.sink = {
			appendCustomEntry: (_type, data) => {
				const record = data as DecisionLogRecord;
				if (record.scores.some(score => score.questionId.startsWith("fit:"))) logged.resolve(record);
				return "entry";
			},
		};
		expect(await prepareSkillHint(catalogue(1), "Repair the system", ctx)).toBeUndefined();
		const record = await logged.promise;
		expect(record.mode).toBe("shadow");
		expect(record.proposed).toEqual(["skill-000"]);
		expect(record.applied).toEqual([]);
	});
	it("discards a skill hint when the task changes while the backend is running", async () => {
		const { backend } = scripted({ "skill-000": 0.9 });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let current = true;
		const ctx = entry({
			...backend,
			evaluate: async (request, context) => {
				entered.resolve();
				await release.promise;
				return backend.evaluate(request, context);
			},
		});
		const pending = prepareSkillHint(catalogue(1), "Repair the system", ctx, true, () => current);
		await entered.promise;
		current = false;
		release.resolve();
		expect(await pending).toBeUndefined();
	});
});

it("evaluates one bounded metadata batch and fits only its top candidates", async () => {
	const { backend, requests } = scripted({
		"skill-000": 0.95,
		"skill-001": 0.9,
		"skill-002": 0.85,
		"skill-003": 0.1,
	});
	expect(
		await evaluateSkillSuggestions(buildSkillCatalogueSnapshot(catalogue(365)), "Repair the system", entry(backend)),
	).toEqual(["skill-000", "skill-001", "skill-002"]);
	expect(requests).toHaveLength(2);
	const broad = requests[0];
	const relevance = broad.questions.filter(question => question.id.startsWith("relevance:"));
	expect(relevance.length).toBeLessThanOrEqual(64);
	expect(relevance.every(question => question.kind === "noul")).toBe(true);
	expect(broad.questions.every(question => question.kind === "noul")).toBe(true);
	expect(requests[1].questions.every(question => question.kind === "noul")).toBe(true);
});

describe("bounded automatic skill retrieval", () => {
	it("makes no judgment request or hint for a standalone greeting", async () => {
		const { backend, requests } = scripted({});
		expect(await prepareSkillHint(catalogue(380), " Hello! ", entry(backend), true)).toBeUndefined();
		expect(requests).toEqual([]);
	});
	it("does not treat a greeting prefix as permission to skip requested work", async () => {
		const skills = catalogue(1);
		skills[0].description = "Rotate the deployment certificate";
		const { backend, requests } = scripted({ "skill-000": 0.95 });
		const hint = await prepareSkillHint(skills, "Hello, rotate the deployment certificate", entry(backend), true);
		expect(requests.length).toBe(2);
		expect(hint?.content).toContain("skill-000");
	});

	it("excludes common-word-only matches before sending the skill catalog", async () => {
		const skills = catalogue(380).map(skill => ({
			...skill,
			description: "Use when fixing the system and checking the deployment",
		}));
		skills[379].description = "Controller swap exhaustion and OOM investigation";
		const { backend, requests } = scripted({ "skill-379": 0.95 });
		const hint = await prepareSkillHint(
			skills,
			"Investigate the Controller swap exhaustion and fix the system",
			entry(backend),
			true,
		);
		const payload = requests[0]?.state.payload;
		const candidates =
			payload && typeof payload === "object" && !Array.isArray(payload) && "candidates" in payload
				? payload.candidates
				: undefined;
		const candidateIds = Array.isArray(candidates)
			? candidates.flatMap(candidate => {
					if (candidate && typeof candidate === "object" && "id" in candidate && typeof candidate.id === "string")
						return [candidate.id];
					return [];
				})
			: [];
		expect(candidateIds).toEqual(["skill-379"]);
		expect(requests[0]?.questions.every(question => question.kind === "noul")).toBe(true);
		expect(hint?.content).toContain("skill-379");
	});

	it("bounds automatic candidates while retaining explicitly requested dependencies", async () => {
		const skills = catalogue(180).map((skill, index) => ({
			...skill,
			description: index < 80 ? "Kubernetes ingress certificate renewal" : "Payroll accounting procedure",
		}));
		skills[179].hide = true;
		skills[179].requiresSkills = ["skill-178"];
		const { backend, requests } = scripted({ "skill-000": 0.95 });
		const hint = await prepareSkillHint(
			skills,
			"Kubernetes ingress certificate renewal; read skill://skill-179",
			entry(backend),
			true,
		);
		const payload = requests[0]?.state.payload;
		const candidates =
			payload && typeof payload === "object" && !Array.isArray(payload) && "candidates" in payload
				? payload.candidates
				: undefined;
		expect(Array.isArray(candidates) && candidates.length).toBeLessThanOrEqual(64);
		expect(
			requests[0]?.questions.filter(question => question.id.startsWith("relevance:")).length,
		).toBeLessThanOrEqual(64);
		expect(hint?.content).toContain("skill-179");
		expect(hint?.content).toContain("skill-178");
	});

	it("uses the discovery fallback rather than sending unrelated metadata", async () => {
		const { backend, requests } = scripted({});
		const hint = await prepareSkillHint(catalogue(380), "qxzvnotaword", entry(backend), true);
		expect(requests).toEqual([]);
		expect(hint?.content).toContain("No reliable shortlist");
	});

	it("caps final ambient recommendations across panels, without truncating explicit skills", async () => {
		const fits = Object.fromEntries([0, 1, 2, 254, 255, 256].map(i => [`skill-${String(i).padStart(3, "0")}`, 0.95]));
		const { backend } = scripted(fits);
		const result = await evaluateSkillSuggestions(
			buildSkillCatalogueSnapshot(catalogue(365)),
			"Repair the system; skill://skill-364",
			entry(backend),
		);
		expect(result).toContain("skill-364");
		expect(result.filter(id => id !== "skill-364").length).toBeLessThanOrEqual(3);
	});
});

it("retains a discovery hint for a greeting accompanied by non-text task input", async () => {
	const { backend, requests } = scripted({});
	const hint = await prepareSkillHint(catalogue(380), "hello", entry(backend), true, () => true, false);
	expect(hint?.content).toContain("No reliable shortlist");
	expect(requests).toEqual([]);
});

describe("explicit skills and canceled turns", () => {
	it("preserves an explicit skill and dependencies when optional ranking times out", async () => {
		const skills = catalogue(3);
		skills[0].requiresSkills = [skills[1].name];
		skills[2].description = "Repair the deployment";
		let calls = 0;
		const ctx = entry({
			...fakeBackend(),
			evaluate: () => {
				calls++;
				return Promise.withResolvers<never>().promise;
			},
		});
		cfgDecisionSkillsDeadlineMs.override(ctx.settings, 10);
		const hint = await prepareSkillHint(skills, "Use skill://skill-000 to repair the deployment", ctx, true);
		expect(calls).toBe(1);
		expect(hint?.content).toContain("Relevant: skill-000, skill-001.");
		// The timed-out ranker never promotes a lexical match to "Relevant"; it is only listed as unverified.
		expect(hint?.content).not.toMatch(/Relevant:[^\n]*skill-002/);
		expect(hint?.content).toContain("- skill-002: Repair the deployment");
	});

	it("discards explicit advice when the caller cancels an in-flight request", async () => {
		const skills = catalogue(2);
		skills[1].description = "Repair the deployment";
		const entered = Promise.withResolvers<void>();
		const controller = new AbortController();
		const ctx = entry({
			...fakeBackend(),
			evaluate: () => {
				entered.resolve();
				return Promise.withResolvers<never>().promise;
			},
		});
		ctx.signal = controller.signal;
		const pending = prepareSkillHint(skills, "Use skill://skill-000 to repair the deployment", ctx, true);
		await entered.promise;
		controller.abort();
		expect(await pending).toBeUndefined();
	});

	for (const stale of [false, true])
		it(`skips metadata discovery for ${stale ? "stale" : "already canceled"} turns`, async () => {
			let metadataReads = 0;
			const skills = catalogue(1);
			Object.defineProperty(skills[0], "description", {
				get: () => {
					metadataReads++;
					return "Repair the deployment";
				},
			});
			const { backend, requests } = scripted({});
			const ctx = entry(backend);
			if (!stale) ctx.signal = AbortSignal.abort();
			expect(await prepareSkillHint(skills, "Repair the deployment", ctx, true, () => !stale)).toBeUndefined();
			expect(metadataReads).toBe(0);
			expect(requests).toEqual([]);
		});
});

describe("task-aware skill hints", () => {
	const history = [{ role: "user" as const, content: "Investigate Controller swap exhaustion", timestamp: 1 }];
	it("retrieves a previous task for a referential follow-up without replacing the user request", async () => {
		const skills = catalogue(1);
		skills[0].description = "Controller swap exhaustion investigation";
		const { backend, requests } = scripted({ "skill-000": 0.95 });
		const request = "Ok work on all of that";
		const hint = await prepareSkillHint(skills, request, entry(backend), true, () => true, true, {
			messages: history,
		});
		expect(hint?.content).toContain("Relevant: skill-000.");
		expect(requests).toHaveLength(2);
		for (const req of requests) {
			expect(req.state.payload).toMatchObject({ request, taskContext: { purpose: "reference-resolution-only" } });
			expect(JSON.stringify(req.state.payload)).toContain("Controller swap exhaustion");
		}
	});
	it("never turns a historical explicit hidden skill into a current explicit request", async () => {
		const skills = catalogue(2);
		skills[0].hide = true;
		skills[1].description = "Controller maintenance";
		const { backend, requests } = scripted({}, true);
		const prior = [
			{ role: "user" as const, content: "Read skill://skill-000 before Controller maintenance", timestamp: 1 },
		];
		const hint = await prepareSkillHint(skills, "Continue", entry(backend), true, () => true, true, {
			messages: prior,
		});
		expect(hint?.content).not.toContain("Relevant: skill-000");
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0].questions)).not.toContain('"id":"skill-000"');
	});
	it("does not carry an earlier task into a new standalone request", async () => {
		const skills = catalogue(2);
		skills[0].description = "Controller swap exhaustion";
		skills[1].description = "Hytale plugin dependencies";
		const { backend, requests } = scripted({ "skill-001": 0.95 });
		const hint = await prepareSkillHint(
			skills,
			"Update Hytale plugin dependencies",
			entry(backend),
			true,
			() => true,
			true,
			{ messages: history },
		);
		expect(hint?.content).toContain("Relevant: skill-001.");
		expect(JSON.stringify(requests)).not.toContain("Controller");
	});
	it("includes task context in state identity instead of reusing another task's result", async () => {
		const skills = catalogue(1);
		skills[0].description = "Controller Hytale maintenance";
		const { backend, requests } = scripted({ "skill-000": 0.95 });
		const ctx = entry(backend);
		await prepareSkillHint(skills, "Continue", ctx, true, () => true, true, { messages: history });
		const first = requests[0]?.state.snapshotId;
		await prepareSkillHint(skills, "Continue", ctx, true, () => true, true, {
			messages: [{ role: "user", content: "Hytale maintenance", timestamp: 2 }],
		});
		expect(first).toBeDefined();
		expect(requests.at(-1)?.state.snapshotId).not.toBe(first);
	});
});
