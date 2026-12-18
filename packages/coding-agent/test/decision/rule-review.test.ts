import { stateDigest } from "../../src/decision/cache";
import * as reviewStoreModule from "../../src/session/rule-review-store";
import type { ReviewEvidenceChange, ReviewSupportSet } from "../../src/session/rule-review-context";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "../../src/config/model-registry";
import { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { AuthStorage } from "../../src/session/auth-storage";
import { assistantMsg } from "../utilities";
import { asGlobalFetch } from "../helpers/fetch-mock";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { $ } from "bun";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { beginRuleReview, finishRuleReview } from "../../src/session/rule-review";
import type { DecisionEntryContext } from "../../src/decision";
import type { DecisionBackend, DecisionRequest } from "../../src/decision/types";
import { fakeBackend, testResult, testSettings } from "./fixtures";
import { cfgJudgmentPrivacyMode } from "../../src/judgment/settings";
import {
	cfgDecisionRuleReviewDeadlineMs,
	cfgDecisionRuleReviewMode,
} from "@oh-my-pi/pi-coding-agent/decision/settings";
const dirs: TempDir[] = [];
afterEach(() => {
	for (const dir of dirs) dir.removeSync();
	dirs.length = 0;
});
const RULE = "Use the existing validation helper rather than duplicating validation logic.";
async function fixture() {
	const dir = TempDir.createSync("omp-rule-review-");
	dirs.push(dir);
	const cwd = dir.path();
	await fs.mkdir(path.join(cwd, ".omp"));
	await fs.mkdir(path.join(cwd, "src"));
	await Bun.write(path.join(cwd, "AGENTS.md"), RULE + "\n");
	await Bun.write(path.join(cwd, "src/api.ts"), "export const value = 1;\n");
	await Bun.write(
		path.join(cwd, ".omp/rule-review.json"),
		JSON.stringify({
			version: 1,
			rules: [
				{
					id: "reuse-validation",
					source: { path: "AGENTS.md", startLine: 1, endLine: 1, quote: RULE },
					scope: ["src/**/*.ts"],
				},
			],
		}),
	);
	await $`git init -q`.cwd(cwd).quiet();
	await $`git add .`.cwd(cwd).quiet();
	await $`git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm initial`.cwd(cwd).quiet();
	return cwd;
}
function context(verdict = "violation", confidence = 0.95) {
	const requests: DecisionRequest[] = [];
	const backend: DecisionBackend = {
		...fakeBackend(),
		modelVersion: "jev-1.13.0",
		evaluate: async request => {
			requests.push(request);
			return testResult(
				Object.fromEntries(
					request.questions.map(q => [
						q.id,
						{
							questionId: q.id,
							version: q.version,
							abstained: false,
							answer: {
								kind: "choice",
								candidateId: verdict,
								confidence,
								confidenceKind: "distribution",
								probabilities: {
									violation: verdict === "violation" ? 0.98 : 0.01,
									no_violation: verdict === "no_violation" ? 0.98 : 0.01,
									insufficient: verdict === "insufficient" ? 0.98 : 0.01,
								},
							},
						},
					]),
				),
				{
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
				},
			);
		},
	};
	const entry: DecisionEntryContext = {
		settings: testSettings({ "decision.backend": "typesafe", "decision.ruleReview.mode": "suggest" }),
		sessionId: "fixture",
		generation: 0,
		sequence: 1,
		agentKind: "main",
		isAdvisorSession: false,
		depth: 0,
		backend,
	};
	return { entry, requests };
}
describe("advisory turn rule review", () => {
	it("is inert when disabled", async () => {
		const { entry, requests } = context();
		cfgDecisionRuleReviewMode.override(entry.settings, "off");
		expect(await beginRuleReview("/not/a/directory", "Fix API", entry)).toBeUndefined();
		expect(requests).toEqual([]);
	});
	it("compares against the dirty starting file without touching the Git index", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		await Bun.write(path.join(cwd, "src/api.ts"), "export const value = 2;\n");
		const index = await $`git diff --cached`.cwd(cwd).text();
		const turn = await beginRuleReview(cwd, "Fix API validation", entry);
		expect(turn).toBeDefined();
		await Bun.write(path.join(cwd, "src/api.ts"), "export const value = 3;\n");
		const report = await finishRuleReview(turn!, entry);
		expect(report?.reason).toBeUndefined();
		expect(report?.status).toBe("reviewed");
		expect(report?.verdicts[0]).toMatchObject({
			ruleId: "reuse-validation",
			verdict: "violation",
			source: "AGENTS.md:1-1",
		});
		const payload = requests[0].state.payload as { changes: ReviewEvidenceChange[] };
		expect(payload.changes).toHaveLength(1);
		expect(payload.changes[0]).toMatchObject({
			path: "src/api.ts",
			coverage: "full-file",
			before: { complete: true },
			after: { complete: true },
		});
		expect(payload.changes[0].before.sections.map(s => s.text)).toEqual(["export const value = 2;\n"]);
		expect(payload.changes[0].after.sections.map(s => s.text)).toEqual(["export const value = 3;\n"]);
		expect(await $`git diff --cached`.cwd(cwd).text()).toBe(index);
		expect(JSON.stringify(report)).not.toContain("export const");
	});
	it("makes no inference for unchanged pre-existing edits", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		await Bun.write(path.join(cwd, "src/api.ts"), "pre-existing edit");
		const turn = await beginRuleReview(cwd, "Explain this API", entry);
		const report = await finishRuleReview(turn!, entry);
		expect(report?.status).toBe("no_changes");
		expect(requests).toEqual([]);
	});
});

describe("rule-review evidence boundaries", () => {
	it("includes committed edits and new files without unrelated scope", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/new.ts"), "export const fresh = true;");
		await Bun.write(path.join(cwd, "secret.env"), "TOKEN=not-for-review");
		await $`git add src/new.ts`.cwd(cwd).quiet();
		await $`git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm update`.cwd(cwd).quiet();
		const report = await finishRuleReview(turn!, entry);
		expect(report?.status).toBe("reviewed");
		expect(JSON.stringify(requests[0].state.payload)).toContain("src/new.ts");
		expect(JSON.stringify(requests)).not.toContain("not-for-review");
	});
	it("rejects a quotation that does not match its cited source", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		await Bun.write(path.join(cwd, "AGENTS.md"), "Different rule\n");
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		const report = await finishRuleReview(turn!, entry);
		expect(report?.reason).toBe("invalid-rules");
		expect(requests).toEqual([]);
	});
	it("invalidates rule changes during a turn", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		await Bun.write(path.join(cwd, "AGENTS.md"), "A different rule");
		const report = await finishRuleReview(turn!, entry);
		expect(report?.reason).toBe("rules-changed");
		expect(requests).toEqual([]);
	});
	it("does not interpret low confidence as a clean review", async () => {
		const cwd = await fixture();
		const { entry } = context("no_violation", 0.2);
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		expect((await finishRuleReview(turn!, entry))?.verdicts[0].verdict).toBe("insufficient");
	});
	it("rejects stale turns without inference", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		let current = true;
		const turn = await beginRuleReview(cwd, "Fix API", entry, () => current);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		current = false;
		expect(await finishRuleReview(turn!, entry)).toBeUndefined();
		expect(requests).toEqual([]);
	});
	it("skips over-budget files instead of silently truncating evidence", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "x".repeat(200000));
		const report = await finishRuleReview(turn!, entry);
		expect(report?.reason).toBe("incomplete-evidence");
		expect(requests).toEqual([]);
	});
	it("never follows symlinks outside the worktree", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await fs.symlink("/etc/passwd", path.join(cwd, "src/unsafe.ts"));
		expect((await finishRuleReview(turn!, entry))?.status).toBe("skipped");
		expect(requests).toEqual([]);
	});
	it("does not run a completed review twice", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		await finishRuleReview(turn!, entry);
		expect(await finishRuleReview(turn!, entry)).toBeUndefined();
		expect(requests).toHaveLength(1);
	});
	it("drops a verdict when evidence changes during inference", async () => {
		const cwd = await fixture();
		const { entry } = context();
		const original = entry.backend!;
		entry.backend = {
			...original,
			evaluate: async (request, ctx) => {
				const result = await original.evaluate(request, ctx);
				await Bun.write(path.join(cwd, "src/api.ts"), "concurrent edit");
				return result;
			},
		};
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		const report = await finishRuleReview(turn!, entry);
		expect(report?.reason).toBe("evidence-changed");
		expect(report?.verdicts).toEqual([]);
	});
	it("honors caller cancellation before sending any content", async () => {
		const cwd = await fixture();
		const { entry, requests } = context();
		const controller = new AbortController();
		entry.signal = controller.signal;
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "new content");
		controller.abort();
		expect(await finishRuleReview(turn!, entry)).toBeUndefined();
		expect(requests).toEqual([]);
	});
});

for (const persistent of [false, true])
	it(`terminal review stays single-turn and ${persistent ? "persists metadata" : "honors no-session"}`, async () => {
		const cwd = await fixture();
		const { entry } = context();
		const databasePath = path.join(cwd, "review-feedback.db");
		const databasePathSpy = vi.spyOn(reviewStoreModule, "ruleReviewDatabasePath").mockReturnValue(databasePath);
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Missing test model");
		const auth = await AuthStorage.create(path.join(cwd, "auth.db"));
		auth.keys.setRuntime("anthropic", "test-key");
		auth.keys.setRuntime("typesafe", "fixture-key");
		const registry = new ModelRegistry(auth, path.join(cwd, "models.yml"));
		let modelCalls = 0;
		let judgmentCalls = 0;
		const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_url, init) => {
				judgmentCalls++;
				const sent = JSON.parse(String(init?.body));
				return Response.json({
					model: "jev-1.13.0",
					answers: Object.fromEntries(
						Object.keys(sent.questions).map(id => [
							id,
							{
								type: "choice",
								choice: "violation",
								confidence: 0.95,
								probabilities: { violation: 0.98, no_violation: 0.01, insufficient: 0.01 },
							},
						]),
					),
					usage: { input_tokens: 30, output_tokens: 1 },
				});
			}),
		);
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Fixture"], tools: [], messages: [] },
			getApiKey: async () => "test-key",
			streamFn: () => {
				modelCalls++;
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					void (async () => {
						await Bun.write(path.join(cwd, "src/api.ts"), "export const value = 4;\n");
						const response = { ...assistantMsg("Finished the API change."), model: model.id };
						stream.push({ type: "done", reason: "stop", message: response });
						stream.end();
					})();
				});
				return stream;
			},
		});
		const session = new AgentSession({
			agent,
			sessionManager: persistent
				? SessionManager.create(cwd, path.join(cwd, "sessions"))
				: SessionManager.inMemory(cwd),
			settings: entry.settings,
			modelRegistry: registry,
		});
		const displayed: string[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "custom") displayed.push(event.message.customType);
		});
		try {
			await session.prompt("Fix API validation");
			expect(modelCalls).toBe(1);
			expect(judgmentCalls).toBe(1);
			expect(displayed.filter(x => x === "rule-review")).toHaveLength(1);
			expect(await Bun.file(databasePath).exists()).toBe(persistent);
			if (persistent) {
				const store = new reviewStoreModule.RuleReviewStore(databasePath, true);
				try {
					expect(store.list(stateDigest(await fs.realpath(cwd)), 20)).toHaveLength(1);
				} finally {
					store.close();
				}
			}
			const reports = session.sessionManager
				.getEntries()
				.filter(e => e.type === "custom" && e.customType === "rule-review");
			expect(reports).toHaveLength(1);
		} finally {
			await session.dispose();
			auth.close();
			fetcher.mockRestore();
			databasePathSpy.mockRestore();
		}
	});

it("honors a shared privacy change after the initial snapshot", async () => {
	const cwd = await fixture();
	const { entry, requests } = context();
	const turn = await beginRuleReview(cwd, "Fix API", entry);
	await Bun.write(path.join(cwd, "src/api.ts"), "changed");
	cfgJudgmentPrivacyMode.set(entry.settings, "no-network");
	expect(await finishRuleReview(turn!, entry)).toBeUndefined();
	expect(requests).toEqual([]);
});
it("an unavailable judgment never becomes a clean result", async () => {
	const cwd = await fixture();
	const { entry } = context();
	cfgDecisionRuleReviewDeadlineMs.override(entry.settings, 10);
	entry.backend = {
		...fakeBackend(),
		modelVersion: "jev-1.13.0",
		evaluate: () => Promise.withResolvers<never>().promise,
	};
	const turn = await beginRuleReview(cwd, "Fix API", entry);
	await Bun.write(path.join(cwd, "src/api.ts"), "changed");
	const report = await finishRuleReview(turn!, entry);
	expect(report?.status).toBe("skipped");
	expect(report?.verdicts).toEqual([]);
});
it("each rule sees only the files to which that rule applies", async () => {
	const cwd = await fixture();
	const { entry, requests } = context();
	const source = { path: "AGENTS.md", startLine: 1, endLine: 1, quote: RULE };
	await fs.mkdir(path.join(cwd, "docs"));
	await Bun.write(
		path.join(cwd, ".omp/rule-review.json"),
		JSON.stringify({
			version: 1,
			rules: [
				{ id: "api-rule", source, scope: ["src/**"] },
				{ id: "docs-rule", source, scope: ["docs/**"] },
			],
		}),
	);
	const turn = await beginRuleReview(cwd, "Update code and docs", entry);
	await Bun.write(path.join(cwd, "src/api.ts"), "changed");
	await Bun.write(path.join(cwd, "docs/guide.md"), "new guide");
	const report = await finishRuleReview(turn!, entry);
	expect(report?.status).toBe("reviewed");
	expect(requests).toHaveLength(2);
	for (const request of requests) {
		const state = request.state.payload as { changes: Array<{ path: string }> };
		expect(state.changes.map(c => c.path)).toEqual(
			request.questions[0].id === "api-rule" ? ["src/api.ts"] : ["docs/guide.md"],
		);
	}
});

describe("focused review evidence", () => {
	it("reviews every changed declaration in a large file without transmitting the whole file", async () => {
		const cwd = await fixture();
		const original =
			Array.from({ length: 1600 }, (_, i) => `export function helper${i}() { return ${i}; }`).join("\n") + "\n";
		await Bun.write(path.join(cwd, "src/api.ts"), original);
		const { entry, requests } = context("no_violation");
		const turn = await beginRuleReview(cwd, "Fix two helpers", entry);
		await Bun.write(
			path.join(cwd, "src/api.ts"),
			original.replace("return 100;", "return 9000;").replace("return 1500;", "return 9500;"),
		);
		const report = await finishRuleReview(turn!, entry);
		expect(report?.status).toBe("reviewed");
		expect(report?.verdicts[0].verdict).toBe("insufficient");
		expect(requests).toHaveLength(1);
		const text = JSON.stringify(requests[0].state.payload);
		expect(text).toContain("return 9000;");
		expect(text).toContain("return 9500;");
		expect(text).not.toContain("function helper700");
		expect(Buffer.byteLength(text)).toBeLessThan(12000);
		expect(text).toContain("changed-units");
	});
	it("adds a tracked unchanged imported helper as evidence and invalidates changed supporting context", async () => {
		const cwd = await fixture();
		await Bun.write(
			path.join(cwd, "src/validation.ts"),
			"export function validate(input: string) { return input.trim().length > 0; }\n",
		);
		await Bun.write(
			path.join(cwd, "src/api.ts"),
			"import {validate} from './validation';\nexport function api(input: string) { return validate(input); }\n",
		);
		await $`git add .`.cwd(cwd).quiet();
		await $`git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm helpers`.cwd(cwd).quiet();
		const rubric = await Bun.file(path.join(cwd, ".omp/rule-review.json")).json();
		rubric.rules[0].scope = ["src/api.ts"];
		await Bun.write(path.join(cwd, ".omp/rule-review.json"), JSON.stringify(rubric));
		const { entry, requests } = context();
		const original = entry.backend!.evaluate;
		entry.backend!.evaluate = async (request, call) => {
			const result = await original(request, call);
			await Bun.write(path.join(cwd, "src/validation.ts"), "export function validate() { return true; }\n");
			return result;
		};
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(
			path.join(cwd, "src/api.ts"),
			"import {validate} from './validation';\nexport function api(input: string) { return input.length > 0; }\n",
		);
		const report = await finishRuleReview(turn!, entry);
		expect(requests).toHaveLength(1);
		const { support } = requests[0].state.payload as { support: ReviewSupportSet };
		expect(support.files).toHaveLength(1);
		expect(support.files[0]).toMatchObject({
			path: "src/validation.ts",
			relation: "imported-definition",
			forFiles: ["src/api.ts"],
		});
		expect(support.files[0].side.sections.map(section => section.text).join("\n")).toContain("input.trim().length");
		expect(report?.status).toBe("skipped");
		expect(report?.reason).toBe("evidence-changed");
		expect(report?.verdicts).toEqual([]);
	});
	it("does not turn a repository-wide rule into a clean result from a local excerpt", async () => {
		const cwd = await fixture();
		const rubric = await Bun.file(path.join(cwd, ".omp/rule-review.json")).json();
		rubric.rules[0].evidence = "repository";
		await Bun.write(path.join(cwd, ".omp/rule-review.json"), JSON.stringify(rubric));
		const { entry } = context("no_violation");
		const turn = await beginRuleReview(cwd, "Fix API", entry);
		await Bun.write(path.join(cwd, "src/api.ts"), "export const value = 4;\n");
		const report = await finishRuleReview(turn!, entry);
		expect(report?.verdicts[0]).toMatchObject({ verdict: "insufficient", reason: "repository-context-incomplete" });
	});
});

it("includes a tracked unchanged local caller without claiming a complete call graph", async () => {
	const cwd = await fixture();
	await Bun.write(path.join(cwd, "src/api.ts"), "export function handle(s: string) {return s;}\n");
	await Bun.write(
		path.join(cwd, "src/consumer.ts"),
		'import {handle} from "./api";\nexport function consume(s: string) {return handle(s);}\n',
	);
	await $`git add .`.cwd(cwd).quiet();
	await $`git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm callers`.cwd(cwd).quiet();
	const { entry, requests } = context();
	const turn = await beginRuleReview(cwd, "Trim input", entry);
	await Bun.write(path.join(cwd, "src/api.ts"), "export function handle(s: string) {return s.trim();}\n");
	const report = await finishRuleReview(turn!, entry);
	expect(report?.status).toBe("reviewed");
	const { support } = requests[0].state.payload as { support: ReviewSupportSet };
	expect(support.files).toHaveLength(1);
	expect(support.files[0]).toMatchObject({
		path: "src/consumer.ts",
		relation: "local-caller",
		forFiles: ["src/api.ts"],
	});
	expect(support.files[0].side.sections.map(section => section.text).join("\n")).toContain("return handle(s);");
	expect(support.exhaustive).toBe(false);
});
it("never imports untracked supporting source into a review", async () => {
	const cwd = await fixture();
	await Bun.write(
		path.join(cwd, "src/private-helper.ts"),
		"export function helper(){return 'untracked-private-marker';}\n",
	);
	await Bun.write(
		path.join(cwd, "src/api.ts"),
		"import {helper} from './private-helper';\nexport function api(){return helper();}\n",
	);
	const { entry, requests } = context();
	const turn = await beginRuleReview(cwd, "Change API", entry);
	await Bun.write(
		path.join(cwd, "src/api.ts"),
		"import {helper} from './private-helper';\nexport function api(){return helper()+1;}\n",
	);
	await finishRuleReview(turn!, entry);
	expect(requests).toHaveLength(1);
	expect(JSON.stringify(requests)).not.toContain("untracked-private-marker");
});
