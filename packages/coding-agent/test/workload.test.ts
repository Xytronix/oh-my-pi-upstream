import { afterEach, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../src/config/settings";
import { deterministicBackend } from "../src/decision/deterministic-backend";
import { createBackendResult } from "../src/decision/backend-utils";
import type { DecisionBackend } from "../src/decision/types";
import * as sdk from "../src/sdk";
import { SessionManager } from "../src/session/session-manager";
import { parseWorkloadSpec, WorkloadSpecError } from "../src/workload/spec";
import { runWorkload } from "../src/workload/runner";

const roots: string[] = [];
const createSession = SessionManager.create.bind(SessionManager);

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

async function workspace() {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-workload-branch-"));
	roots.push(root);
	const cwd = path.join(root, "work");
	await fs.mkdir(cwd);
	vi.spyOn(SessionManager, "create").mockImplementation(directory =>
		createSession(directory, path.join(root, "sessions")),
	);
	return cwd;
}

function branchBackend(choice: string): DecisionBackend {
	return {
		...deterministicBackend,
		id: "typesafe",
		modelVersion: "jev-1.13.0",
		capabilities: { ...deterministicBackend.capabilities, confidenceKind: "distribution" },
		status: () => ({ ...deterministicBackend.status(), id: "typesafe" }),
		evaluate: async (request, context) => {
			const result = createBackendResult(request, context, "typesafe", "jev-1.13.0");
			for (const question of request.questions) {
				if (question.kind !== "choice") continue;
				result.results[question.id] = {
					questionId: question.id,
					version: question.version,
					abstained: false,
					answer: {
						kind: "choice",
						candidateId: choice,
						confidence: 1,
						confidenceKind: "distribution",
						probabilities: Object.fromEntries(
							question.candidates.map(candidate => [candidate.label, candidate.id === choice ? 1 : 0]),
						),
					},
				};
			}
			return result;
		},
	};
}

function branchSpec(cwd: string, unselectedAgent = false) {
	return parseWorkloadSpec(
		`
name: branching
steps:
  - id: choose
    decide:
      instructions: Choose the applicable declared branch
      state: alpha is applicable
      choices: {alpha: Run alpha, beta: Run beta}
      fallback: beta
  - id: alpha
    needs: [choose]
    when: {step: choose, is: alpha}
    ${unselectedAgent ? 'prompt: "Must never run"' : 'run: ["touch", "alpha"]'}
  - id: beta
    needs: [choose]
    when: {step: choose, is: beta}
    run: ["touch", "beta"]
  - id: alpha_child
    needs: [alpha]
    run: ["touch", "alpha-child"]
  - id: beta_child
    needs: [beta]
    run: ["touch", "beta-child"]
`,
		path.join(cwd, "branch.yml"),
	);
}

function settings(mode: "off" | "suggest" | "shadow" | "automatic") {
	return Settings.isolated({
		"decision.backend": "typesafe",
		"decision.workloadBranch.mode": mode,
	});
}

test("automatic decisions execute only their selected subtree", async () => {
	const cwd = await workspace();
	const result = await runWorkload(
		branchSpec(cwd),
		{},
		{ cwd, settings: settings("automatic"), decisionBackend: branchBackend("alpha") },
	);
	expect(result.status).toBe("ok");
	expect((await fs.readdir(cwd)).sort()).toEqual(["alpha", "alpha-child"]);
	expect(result.steps.find(step => step.id === "beta_child")).toMatchObject({ status: "skipped", intentional: true });
});

test("disabled decisions use the declared fallback without resolving an unselected agent", async () => {
	const cwd = await workspace();
	vi.spyOn(sdk, "discoverAuthStorage").mockRejectedValue(new Error("No chat credentials are available"));
	const result = await runWorkload(branchSpec(cwd, true), {}, { cwd, settings: settings("off") });
	expect(result.status).toBe("ok");
	expect((await fs.readdir(cwd)).sort()).toEqual(["beta", "beta-child"]);
});

test("an out-of-set model answer cannot select an undeclared branch", async () => {
	const cwd = await workspace();
	const result = await runWorkload(
		branchSpec(cwd),
		{},
		{ cwd, settings: settings("automatic"), decisionBackend: branchBackend("undeclared") },
	);
	expect(result.status).toBe("ok");
	expect((await fs.readdir(cwd)).sort()).toEqual(["beta", "beta-child"]);
	expect(result.steps.find(step => step.id === "choose")?.decision?.applied).toBe(false);
});

test("shadow decisions record their proposal but execute the fallback subtree", async () => {
	const cwd = await workspace();
	const result = await runWorkload(
		branchSpec(cwd),
		{},
		{ cwd, settings: settings("shadow"), decisionBackend: branchBackend("alpha") },
	);
	expect(result.status).toBe("ok");
	expect((await fs.readdir(cwd)).sort()).toEqual(["beta", "beta-child"]);
	const journal = await fs.readFile(result.sessionFile!, "utf8");
	const decisions = journal
		.split("\n")
		.filter(Boolean)
		.map(line => JSON.parse(line))
		.filter(row => row.customType === "decision");
	expect(
		decisions.some(
			row =>
				row.data.feature === "workloadBranch" && row.data.mode === "shadow" && row.data.proposed.includes("alpha"),
		),
	).toBe(true);
});

test("conditional branches require a declared choice and dependency", () => {
	expect(() =>
		parseWorkloadSpec(
			`
name: invalid
steps:
  - id: choose
    decide: {instructions: Pick, state: input, choices: {alpha: First, beta: Second}, fallback: beta}
  - id: branch
    when: {step: choose, is: absent}
    run: ["true"]
`,
			"/tmp/invalid-workload.yml",
		),
	).toThrow(WorkloadSpecError);
});
