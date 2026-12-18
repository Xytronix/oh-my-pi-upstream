/**
 * One table, every entry point. `fixtures/model-policy/model-policy-cases.json` is byte-identical to
 * the Supervisor's `supervisor/testdata/model-policy-cases.json`, whose `TestModelPolicyCases` runs
 * the same (model, thinking) cases through the Supervisor validator against the same
 * `omp models --policy --json` output. Here the cases run through the task and eval per-call
 * preflight and the `omp -p` CLI guard, and every path must give the case's answer.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { ModelPolicyError } from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { checkCliModelPolicy } from "@oh-my-pi/pi-coding-agent/main";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import {
	resolveEffectiveSubagentPolicy,
	StructuredSubagentError,
} from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

interface PolicyMenu {
	mode: string;
	select: string;
	fallback: string;
	cli: string;
	models: { id: string; route: string; efforts: string[]; chainOnly?: boolean; chat?: boolean }[];
	roles: { role: string; model?: string; effort?: string; guide?: string }[];
}

interface PolicyCase {
	name: string;
	model: string;
	thinking: string;
	allow: boolean;
	paths?: string[];
}

const fixture = JSON.parse(
	fs.readFileSync(path.join(import.meta.dir, "../fixtures/model-policy/model-policy-cases.json"), "utf8"),
) as { policy: PolicyMenu; cases: PolicyCase[] };

const AGENT: AgentDefinition = {
	name: "worker",
	description: "Test worker",
	systemPrompt: "Do the assigned work.",
	source: "bundled",
};

/** The operator settings that produce the fixture's `omp models --policy --json` output. */
function policySettings(): Settings {
	const { policy } = fixture;
	const routes = [
		...new Set(
			policy.models
				.filter(model => model.route !== model.id && model.route.endsWith(model.id))
				.map(model => model.route.slice(0, -model.id.length)),
		),
	];
	return Settings.isolated({
		"task.isolation.enabled": false,
		"task.maxRecursionDepth": 2,
		"modelPolicy.mode": policy.mode,
		"modelPolicy.select": policy.select,
		"modelPolicy.fallback": policy.fallback,
		"modelPolicy.cli": policy.cli,
		"modelPolicy.models": Object.fromEntries(policy.models.map(model => [model.id, model.efforts])),
		"modelPolicy.chainOnly": policy.models.filter(model => model.chainOnly).map(model => model.id),
		// The host catalog below calls every model chat; the policy's kinds must still win.
		"modelPolicy.kinds": Object.fromEntries(
			policy.models.map(model => [model.id, model.chat === false ? "tts" : "chat"]),
		),
		"modelPolicy.routes": Object.fromEntries(routes.map((prefix, index) => [`host${index}`, prefix])),
		"modelPolicy.guide": Object.fromEntries(
			policy.roles.filter(role => role.guide).map(role => [role.role, role.guide]),
		),
		modelRoles: Object.fromEntries(
			policy.roles.map(role => [role.role, role.effort ? `${role.model}:${role.effort}` : role.model]),
		),
	});
}

/** Every model the fixture names, canonical and route forms, as this host's available chat models. */
function hostModels(): Model[] {
	const ids = new Set<string>();
	for (const model of fixture.policy.models) ids.add(model.id).add(model.route);
	for (const role of fixture.policy.roles) if (role.model) ids.add(role.model);
	return [...ids].map(id => {
		const slash = id.indexOf("/");
		return createMockModel({ provider: id.slice(0, slash), id: id.slice(slash + 1) });
	});
}

function toolSession(settings: Settings): ToolSession {
	const models = hostModels();
	const session = {
		cwd: "/tmp",
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getSessionAgents: () => [],
		getActiveModelString: () => "mock/parent",
		getActiveModelSelector: () => "mock/parent",
		getPlanModeState: () => undefined,
		modelRegistry: {
			getAll: () => models,
			getAvailable: () => models,
			awaitBackgroundRefresh: async () => {},
			isBackgroundRefreshPending: () => false,
		},
	};
	return session as unknown as ToolSession;
}

async function perCallAllows(kind: "task" | "eval", testCase: PolicyCase): Promise<boolean> {
	vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({ agents: [AGENT], projectAgentsDir: null });
	const effort = testCase.thinking && testCase.thinking !== "auto" ? (testCase.thinking as Effort) : undefined;
	try {
		await resolveEffectiveSubagentPolicy({
			session: toolSession(policySettings()),
			invocationKind: kind,
			assignment: "Inspect the target.",
			agent: AGENT.name,
			perCallModel: testCase.model,
			...(effort ? { effort } : {}),
		});
		return true;
	} catch (error) {
		if (error instanceof StructuredSubagentError) return false;
		throw error;
	}
}

function cliAllows(testCase: PolicyCase): boolean {
	const parsed = {
		model: testCase.model || undefined,
		thinking: (testCase.thinking || undefined) as never,
	};
	try {
		checkCliModelPolicy(parsed, undefined, policySettings(), { PI_TOOL_CALL_ID: "call-1" });
		return true;
	} catch (error) {
		if (error instanceof ModelPolicyError) return false;
		throw error;
	}
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("model policy case table shared with Supervisor", () => {
	it("has cases for every path", () => {
		expect(fixture.policy.mode).toBe("enforce");
		expect(fixture.cases.length).toBeGreaterThan(20);
	});

	for (const testCase of fixture.cases) {
		const paths = testCase.paths ?? ["task", "eval", "cli", "supervisor"];
		it(`${testCase.name}: ${testCase.allow ? "allowed" : "refused"} on ${paths.join(", ")}`, async () => {
			const answers: Record<string, boolean> = {};
			if (paths.includes("task")) answers.task = await perCallAllows("task", testCase);
			if (paths.includes("eval")) answers.eval = await perCallAllows("eval", testCase);
			if (paths.includes("cli")) answers.cli = cliAllows(testCase);
			const expected = Object.fromEntries(Object.keys(answers).map(key => [key, testCase.allow]));
			expect(answers).toEqual(expected);
		});
	}

	it("leaves the CLI alone outside an agent's bash tool under cli: agent-children", () => {
		const refused = fixture.cases.find(testCase => !testCase.allow && testCase.model);
		if (!refused) throw new Error("Expected a refused case");
		expect(
			checkCliModelPolicy({ model: refused.model, thinking: undefined }, undefined, policySettings(), {}),
		).toBeUndefined();
	});
});
