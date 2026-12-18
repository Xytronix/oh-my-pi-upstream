import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { STANDARD_EFFORTS } from "@oh-my-pi/pi-catalog/effort";
import {
	checkModelSelection,
	loadModelPolicy,
	modelPolicyConfigWarnings,
	resolvePolicySelection,
	splitPolicySelector,
} from "@oh-my-pi/pi-coding-agent/config/model-policy";
import { normalizeModelPatternList } from "@oh-my-pi/pi-coding-agent/config/model-patterns";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgRetryFallbackChains } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

const FIXTURE = path.join(import.meta.dir, "../fixtures/model-policy/legacy.yml");
const KIND_ROLES = new Set(["image", "web", "speech", "dictation", "judge"]);

interface LegacyConfig {
	modelRoles: Record<string, string>;
	task: {
		perCallModelAllow: string[];
		agentModelOverrides: Record<string, string>;
	};
	retry: { fallbackChains: Record<string, string[]> };
}

const legacy = YAML.parse(fs.readFileSync(FIXTURE, "utf8")) as LegacyConfig;
const dirs: TempDir[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) dir.removeSync();
});

async function loadLegacyConfig(): Promise<Settings> {
	const dir = TempDir.createSync("@omp-model-policy-migration-");
	dirs.push(dir);
	fs.mkdirSync(dir.join("agent"), { recursive: true });
	fs.copyFileSync(FIXTURE, dir.join("agent", "config.yml"));
	return Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.join("agent") });
}

/** Concrete `provider/id[:effort]` patterns of a role value or chain entry. */
function concrete(value: string): string[] {
	return normalizeModelPatternList(value).filter(pattern => pattern.includes("/") && !pattern.startsWith("@"));
}

describe("modelPolicy migration of the sample project's legacy config", () => {
	it("folds the per-call keys into modelPolicy, in report mode", async () => {
		const settings = await loadLegacyConfig();
		const policy = loadModelPolicy(settings);
		expect(policy.configured).toBe(true);
		expect(policy.mode).toBe("report");
		expect(policy.select).toBe("on");
		expect(policy.fallback).toBe("within-policy");
	});

	it("keeps every chat role value at its own effort, the analysis role included", async () => {
		const settings = await loadLegacyConfig();
		const policy = loadModelPolicy(settings);
		const chatRoles = Object.entries(legacy.modelRoles).filter(([role]) => !KIND_ROLES.has(role));
		expect(chatRoles.map(([role]) => role)).toContain("analysis");
		for (const [role, value] of chatRoles) {
			for (const pattern of concrete(value)) {
				const { identity, effort } = splitPolicySelector(policy, pattern);
				expect({
					role,
					verdict: checkModelSelection(policy, { path: "implicit", model: identity, effort }),
				}).toEqual({
					role,
					verdict: { allowed: true },
				});
			}
			// The same answer through the selector form every caller uses (`@analysis`, `omp -p --model @analysis`).
			expect({
				role,
				verdict: checkModelSelection(policy, resolvePolicySelection(settings, "cli", `@${role}`)),
			}).toEqual({ role, verdict: { allowed: true } });
		}
		expect(checkModelSelection(policy, resolvePolicySelection(settings, "task", "@analysis:max"))).toEqual({
			allowed: true,
		});
		expect(policy.models.get("sample2/model-10:free")).toContain("max");
	});

	it("keeps every allowlisted model at every effort the old ceiling allowed", async () => {
		const settings = await loadLegacyConfig();
		const policy = loadModelPolicy(settings);
		for (const id of legacy.task.perCallModelAllow) {
			for (const effort of ["off", ...STANDARD_EFFORTS]) {
				expect({ id, effort, verdict: checkModelSelection(policy, { path: "task", model: id, effort }) }).toEqual({
					id,
					effort,
					verdict: { allowed: true },
				});
			}
		}
	});

	it("keeps every retry chain entry and agent override", async () => {
		const settings = await loadLegacyConfig();
		const policy = loadModelPolicy(settings);
		const patterns = [
			...Object.entries(legacy.retry.fallbackChains)
				.filter(([key]) => !KIND_ROLES.has(key))
				.flatMap(([, chain]) => chain.flatMap(concrete)),
			...Object.values(legacy.task.agentModelOverrides).flatMap(value =>
				value.startsWith("@") ? concrete(legacy.modelRoles[value.slice(1)] ?? "") : concrete(value),
			),
		];
		expect(patterns.length).toBeGreaterThan(20);
		for (const pattern of patterns) {
			const { identity, effort } = splitPolicySelector(policy, pattern);
			expect({
				pattern,
				verdict: checkModelSelection(policy, { path: "fallback", model: identity, effort }),
			}).toEqual({
				pattern,
				verdict: { allowed: true },
			});
		}
		expect(modelPolicyConfigWarnings(settings, cfgRetryFallbackChains.get(settings))).toEqual([]);
	});

	it("grants nothing the legacy config did not run", async () => {
		const settings = await loadLegacyConfig();
		const policy = loadModelPolicy(settings);
		expect(checkModelSelection(policy, { path: "task", model: "openai/gpt-5" }).allowed).toBe(false);
		// analysis ran only at its role's level; the allowlist never named it.
		expect(checkModelSelection(policy, resolvePolicySelection(settings, "task", "@analysis:low")).allowed).toBe(
			false,
		);
	});
});

describe("task.maxEffortByModel migration", () => {
	async function loadConfig(config: unknown): Promise<Settings> {
		const dir = TempDir.createSync("@omp-model-policy-migration-");
		dirs.push(dir);
		fs.mkdirSync(dir.join("agent"), { recursive: true });
		fs.writeFileSync(dir.join("agent", "config.yml"), YAML.stringify(config));
		return Settings.loadIsolated({ cwd: dir.path(), agentDir: dir.join("agent") });
	}
	const upTo = (effort: string): string[] => [
		"off",
		...STANDARD_EFFORTS.slice(0, STANDARD_EFFORTS.indexOf(effort as never) + 1),
	];

	it("caps each allowlisted model at its longest matching pattern, below task.maxEffort", async () => {
		const settings = await loadConfig({
			task: {
				perCallModelAllow: ["anthropic/claude-haiku-4-5", "anthropic/claude-opus-4-5", "openai/gpt-5.5"],
				maxEffort: "xhigh",
				maxEffortByModel: { haiku: "medium", "anthropic/": "high", "claude-haiku": "low", "openai/": "max" },
			},
		});
		const policy = loadModelPolicy(settings);
		expect(policy.models.get("anthropic/claude-haiku-4-5")).toEqual(upTo("low"));
		expect(policy.models.get("anthropic/claude-opus-4-5")).toEqual(upTo("high"));
		// A cap above task.maxEffort has no effect.
		expect(policy.models.get("openai/gpt-5.5")).toEqual(upTo("xhigh"));
	});

	it("lowers the efforts a modelPolicy.models in the same config already lists", async () => {
		const settings = await loadConfig({
			modelPolicy: { mode: "enforce", models: { "openai/gpt-5.5": ["low", "high", "xhigh"], "openai/gpt-5.6": [] } },
			task: { maxEffortByModel: { "gpt-5.5": "medium", "gpt-5.6": "low" } },
		});
		const policy = loadModelPolicy(settings);
		expect(policy.models.get("openai/gpt-5.5")).toEqual(["low"]);
		expect(policy.models.get("openai/gpt-5.6")).toEqual([]);
	});
});
